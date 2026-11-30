use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

const SUPPORTED_TEXT_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "yaml", "yml", "json", "toml", "conf", "cfg", "ini", "csv", "sh",
    "ps1", "rst", "log", "html", "htm", "xml", "env.example",
];

/// Generous document limits enabled by per-file mtime+size caching and inverted-index BM25 search.
const MAX_TEXT_FILE_BYTES: u64 = 20 * 1024 * 1024; // 20 MB per plain-text / HTML / config document
const MAX_CHM_FILE_BYTES: u64 = 300 * 1024 * 1024; // 300 MB per compiled CHM manual (Huawei/H3C/Ruijie/Cisco)
const MAX_SCAN_FILES: usize = 2_000;
const CHUNK_TARGET_CHARS: usize = 1_150;
const MAX_CHM_PAGES_PER_ARCHIVE: usize = 25_000;
const MAX_SINGLE_HTML_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KbDocInfo {
    pub path: String,
    pub title: String,
    pub size_bytes: u64,
    pub modified_ts: u64,
    pub is_managed: bool,
    pub doc_type: String, // "text" | "chm"
    pub page_count: Option<usize>,
    pub indexed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KbSearchHit {
    pub path: String,
    pub doc_title: String,
    pub section: String,
    pub snippet: String,
    pub score: f64,
    pub start_line: usize,
}

#[derive(Debug, Clone)]
struct KbChunk {
    path: String,
    doc_title: String,
    section: String,
    text: String,
    start_line: usize,
    token_len: usize,
}

#[derive(Debug, Clone)]
struct IndexedDocument {
    size_bytes: u64,
    modified_ts: u64,
    chunks: Vec<KbChunk>,
    /// Inverted index: token -> list of (chunk_index, term_frequency)
    postings: HashMap<String, Vec<(usize, u32)>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChmCacheMeta {
    source_path: String,
    size_bytes: u64,
    modified_ts: u64,
    title: String,
    page_count: usize,
    chunk_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChmCachedPage {
    rel_path: String,
    title: String,
    text: String,
}

static KB_RUNTIME_CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<IndexedDocument>>>> = OnceLock::new();

fn runtime_cache() -> &'static Mutex<HashMap<PathBuf, Arc<IndexedDocument>>> {
    KB_RUNTIME_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Returns the default managed knowledge directory (`~/Documents/AITerminal/knowledge`).
pub fn get_managed_kb_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    let base = std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    #[cfg(not(target_os = "windows"))]
    let base = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());

    let dir = base.join("Documents").join("AITerminal").join("knowledge");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Hidden persistent cache directory for extracted CHM manual pages & metadata.
fn get_chm_cache_root() -> PathBuf {
    let dir = get_managed_kb_dir().join(".chm_cache");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn is_chm_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("chm"))
        .unwrap_or(false)
}

fn is_html_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("htm") || e.eq_ignore_ascii_case("html"))
        .unwrap_or(false)
}

fn is_supported_kb_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_lowercase();
    if fname.starts_with('.') {
        return false;
    }
    if is_chm_file(path) {
        return true;
    }
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let lower_ext = ext.to_lowercase();
        SUPPORTED_TEXT_EXTENSIONS.contains(&lower_ext.as_str())
    } else {
        fname == "hosts" || fname == "dockerfile" || fname == "makefile"
    }
}

fn file_size_and_mtime(path: &Path) -> (u64, u64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return (0, 0);
    };
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    (size, mtime)
}

fn collect_files_recursive(root: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 6 || out.len() >= MAX_SCAN_FILES {
        return;
    }
    if root.is_file() {
        if is_supported_kb_file(root) {
            if let Ok(meta) = std::fs::metadata(root) {
                let limit = if is_chm_file(root) {
                    MAX_CHM_FILE_BYTES
                } else {
                    MAX_TEXT_FILE_BYTES
                };
                if meta.len() <= limit {
                    out.push(root.to_path_buf());
                }
            }
        }
        return;
    }
    let entries = match std::fs::read_dir(root) {
        Ok(rd) => rd,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_SCAN_FILES {
            break;
        }
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if name.starts_with('.')
            || name == "node_modules"
            || name == "target"
            || name == "dist"
        {
            continue;
        }
        if p.is_dir() {
            collect_files_recursive(&p, depth + 1, out);
        } else if is_supported_kb_file(&p) {
            if let Ok(meta) = entry.metadata() {
                let limit = if is_chm_file(&p) {
                    MAX_CHM_FILE_BYTES
                } else {
                    MAX_TEXT_FILE_BYTES
                };
                if meta.len() <= limit {
                    out.push(p);
                }
            }
        }
    }
}

fn collect_all_kb_paths(extra_sources: &[String]) -> Vec<(PathBuf, bool)> {
    let mut seen = HashSet::new();
    let mut results = Vec::new();

    let managed_dir = get_managed_kb_dir();
    let mut managed_files = Vec::new();
    collect_files_recursive(&managed_dir, 0, &mut managed_files);
    for p in managed_files {
        let canonical = p.canonicalize().unwrap_or_else(|_| p.clone());
        if seen.insert(canonical) {
            results.push((p, true));
        }
    }

    for src in extra_sources {
        let trimmed = src.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = PathBuf::from(trimmed);
        if !path.exists() {
            continue;
        }
        let mut found = Vec::new();
        collect_files_recursive(&path, 0, &mut found);
        for p in found {
            let canonical = p.canonicalize().unwrap_or_else(|_| p.clone());
            if seen.insert(canonical) {
                results.push((p, false));
            }
        }
    }

    results
}

fn strip_unc_prefix(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        s
    }
}

/// Decodes raw document/HTML bytes supporting UTF-8, UTF-16 BOM, explicit charset, and GB18030/GBK
/// (very common in Chinese network vendor CHM manuals from Huawei/H3C/Ruijie).
pub fn decode_document_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).to_string();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return cow.to_string();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return cow.to_string();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }

    // Inspect head for HTML <meta charset=...> hint
    let head_len = bytes.len().min(2048);
    let head_ascii = String::from_utf8_lossy(&bytes[..head_len]).to_lowercase();
    if head_ascii.contains("big5") {
        let (cow, _, _) = encoding_rs::BIG5.decode(bytes);
        return cow.to_string();
    }
    if head_ascii.contains("shift_jis") || head_ascii.contains("shift-jis") {
        let (cow, _, _) = encoding_rs::SHIFT_JIS.decode(bytes);
        return cow.to_string();
    }
    if head_ascii.contains("windows-1252") || head_ascii.contains("iso-8859-1") {
        let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
        return cow.to_string();
    }

    // Default fallback for non-UTF-8 CJK manuals: GB18030 (superset of GBK & GB2312)
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.to_string()
}

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '&' {
            out.push(c);
            continue;
        }
        let mut entity = String::new();
        let mut closed = false;
        for _ in 0..12 {
            match chars.peek().copied() {
                Some(';') => {
                    chars.next();
                    closed = true;
                    break;
                }
                Some(ch) if ch.is_ascii_alphanumeric() || ch == '#' => {
                    entity.push(ch);
                    chars.next();
                }
                _ => break,
            }
        }
        if !closed {
            out.push('&');
            out.push_str(&entity);
            continue;
        }
        match entity.as_str() {
            "nbsp" | "ensp" | "emsp" => out.push(' '),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "amp" => out.push('&'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            "copy" => out.push('©'),
            "reg" => out.push('®'),
            "mdash" => out.push('—'),
            "ndash" => out.push('–'),
            "hellip" => out.push_str("..."),
            s if s.starts_with("#x") || s.starts_with("#X") => {
                if let Some(ch) = u32::from_str_radix(&s[2..], 16).ok().and_then(char::from_u32) {
                    out.push(ch);
                }
            }
            s if s.starts_with('#') => {
                if let Some(ch) = s[1..].parse::<u32>().ok().and_then(char::from_u32) {
                    out.push(ch);
                }
            }
            _ => {
                out.push('&');
                out.push_str(&entity);
                out.push(';');
            }
        }
    }
    out
}

/// Converts an HTML manual page into clean Markdown-like plain text while extracting its title,
/// preserving headings, CLI `<pre>` code blocks, and parameter table structure.
pub fn html_to_clean_text(html: &str) -> (Option<String>, String) {
    let mut title: Option<String> = None;

    // Extract <title>...</title> first (case-insensitive)
    let lower = html.to_lowercase();
    if let Some(t_start) = lower.find("<title") {
        if let Some(gt) = lower[t_start..].find('>') {
            let content_start = t_start + gt + 1;
            if let Some(t_end) = lower[content_start..].find("</title>") {
                let raw_t = &html[content_start..content_start + t_end];
                let cleaned_t = decode_html_entities(raw_t).trim().to_string();
                if !cleaned_t.is_empty() {
                    title = Some(cleaned_t);
                }
            }
        }
    }

    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut out = String::with_capacity(len / 2);
    let mut in_pre = false;
    let mut skip_until_tag: Option<&str> = None;

    while i < len {
        if let Some(end_tag) = skip_until_tag {
            // Case-insensitive search for closing tag
            if let Some(pos) = lower[i..].find(end_tag) {
                i = i + pos + end_tag.len();
                skip_until_tag = None;
            } else {
                break;
            }
            continue;
        }

        if bytes[i] == b'<' {
            // HTML comment <!-- ... -->
            if html[i..].starts_with("<!--") {
                if let Some(end_c) = html[i + 4..].find("-->") {
                    i = i + 4 + end_c + 3;
                    continue;
                } else {
                    break;
                }
            }
            // Locate closing '>'
            let Some(rel_gt) = html[i..].find('>') else {
                break;
            };
            let tag_raw = &html[i + 1..i + rel_gt];
            let tag_trim = tag_raw.trim();
            let is_closing = tag_trim.starts_with('/');
            let name_part = if is_closing {
                tag_trim[1..].trim_start()
            } else {
                tag_trim
            };
            let tag_name: String = name_part
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .collect::<String>()
                .to_lowercase();

            i = i + rel_gt + 1;

            if !is_closing {
                match tag_name.as_str() {
                    "script" => {
                        skip_until_tag = Some("</script>");
                        continue;
                    }
                    "style" => {
                        skip_until_tag = Some("</style>");
                        continue;
                    }
                    "head" => {
                        skip_until_tag = Some("</head>");
                        continue;
                    }
                    "noscript" => {
                        skip_until_tag = Some("</noscript>");
                        continue;
                    }
                    "h1" => out.push_str("\n# "),
                    "h2" => out.push_str("\n## "),
                    "h3" => out.push_str("\n### "),
                    "h4" => out.push_str("\n#### "),
                    "p" | "div" | "br" | "tr" | "dt" | "dd" | "section" | "article" | "hr" => {
                        out.push('\n');
                    }
                    "li" => out.push_str("\n- "),
                    "pre" => {
                        in_pre = true;
                        out.push('\n');
                    }
                    "td" | "th" => out.push_str(" | "),
                    _ => {}
                }
            } else {
                match tag_name.as_str() {
                    "h1" | "h2" | "h3" | "h4" | "p" | "div" | "tr" | "li" | "table" => {
                        out.push('\n');
                    }
                    "pre" => {
                        in_pre = false;
                        out.push('\n');
                    }
                    _ => {}
                }
            }
            continue;
        }

        // Gather text segment until next '<'
        let next_lt = html[i..].find('<').map(|p| i + p).unwrap_or(len);
        let segment = decode_html_entities(&html[i..next_lt]);
        if in_pre {
            out.push_str(&segment);
        } else {
            let mut prev_space = false;
            for ch in segment.chars() {
                if ch.is_whitespace() {
                    if !prev_space {
                        out.push(' ');
                        prev_space = true;
                    }
                } else {
                    out.push(ch);
                    prev_space = false;
                }
            }
        }
        i = next_lt;
    }

    // Normalize lines & collapse excessive blank lines
    let mut normalized = String::with_capacity(out.len());
    let mut blank_run = 0usize;
    let mut first_heading: Option<String> = None;
    for raw_line in out.lines() {
        let trimmed_end = raw_line.trim_end();
        let trimmed = trimmed_end.trim();
        if trimmed.is_empty() || trimmed == "|" {
            blank_run += 1;
            if blank_run <= 1 && !normalized.is_empty() {
                normalized.push('\n');
            }
            continue;
        }
        blank_run = 0;
        if first_heading.is_none() && trimmed.starts_with('#') {
            let h = trimmed.trim_start_matches('#').trim();
            if !h.is_empty() {
                first_heading = Some(h.to_string());
            }
        }
        normalized.push_str(trimmed_end);
        normalized.push('\n');
    }

    if title.is_none() {
        title = first_heading;
    }

    (title, normalized.trim().to_string())
}

/// Parses HTML Help `.hhc` Table-of-Contents file into `lowercase_rel_path -> "Parent / Topic"`.
fn parse_hhc_toc_map(extract_root: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(entries) = std::fs::read_dir(extract_root) else {
        return map;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("hhc"))
            .unwrap_or(false)
        {
            if let Ok(bytes) = std::fs::read(&p) {
                let text = decode_document_bytes(&bytes);
                extract_hhc_entries(&text, &mut map);
            }
        }
    }
    map
}

fn extract_hhc_entries(hhc: &str, out: &mut HashMap<String, String>) {
    let lower = hhc.to_lowercase();
    let mut pos = 0usize;
    let mut stack: Vec<String> = Vec::new();
    let mut last_name: Option<String> = None;

    while pos < lower.len() {
        let next_ul = lower[pos..].find("<ul");
        let next_end_ul = lower[pos..].find("</ul>");
        let next_obj = lower[pos..].find("<object");

        let min_rel = [next_ul, next_end_ul, next_obj].into_iter().flatten().min();
        let Some(rel) = min_rel else { break };
        let abs = pos + rel;

        if next_ul == Some(rel) {
            if let Some(ref name) = last_name {
                stack.push(name.clone());
            }
            pos = abs + 3;
        } else if next_end_ul == Some(rel) {
            stack.pop();
            pos = abs + 5;
        } else {
            let Some(end_obj_rel) = lower[abs..].find("</object>") else {
                break;
            };
            let block = &hhc[abs..abs + end_obj_rel];
            let block_lower = &lower[abs..abs + end_obj_rel];
            let mut item_name: Option<String> = None;
            let mut item_local: Option<String> = None;

            let mut ppos = 0usize;
            while let Some(pr) = block_lower[ppos..].find("<param") {
                let pstart = ppos + pr;
                let Some(pgt) = block_lower[pstart..].find('>') else {
                    break;
                };
                let tag = &block[pstart..pstart + pgt + 1];
                let pname = extract_html_attr(tag, "name").unwrap_or_default().to_lowercase();
                let pval = extract_html_attr(tag, "value").unwrap_or_default();
                if pname == "name" && !pval.trim().is_empty() {
                    item_name = Some(decode_html_entities(pval.trim()));
                } else if pname == "local" && !pval.trim().is_empty() {
                    item_local = Some(pval.trim().to_string());
                }
                ppos = pstart + pgt + 1;
            }

            if let Some(name) = item_name {
                last_name = Some(name.clone());
                if let Some(local) = item_local {
                    let clean_local = local
                        .split('#')
                        .next()
                        .unwrap_or(&local)
                        .replace('\\', "/")
                        .trim_start_matches('/')
                        .to_lowercase();
                    if !clean_local.is_empty() {
                        let breadcrumb = if stack.is_empty() {
                            name
                        } else {
                            let prefix: Vec<&str> = stack
                                .iter()
                                .rev()
                                .take(2)
                                .collect::<Vec<_>>()
                                .into_iter()
                                .rev()
                                .map(|s| s.as_str())
                                .collect();
                            format!("{} / {}", prefix.join(" / "), name)
                        };
                        out.entry(clean_local).or_insert(breadcrumb);
                    }
                }
            }
            pos = abs + end_obj_rel + 9;
        }
    }
}

fn extract_html_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_lowercase();
    let needle = format!("{}=", attr_name.to_lowercase());
    let idx = lower.find(&needle)?;
    let rest = tag[idx + needle.len()..].trim_start();
    if let Some(after_q) = rest.strip_prefix('"') {
        let end = after_q.find('"')?;
        Some(after_q[..end].to_string())
    } else if let Some(after_q) = rest.strip_prefix('\'') {
        let end = after_q.find('\'')?;
        Some(after_q[..end].to_string())
    } else {
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '>')
            .unwrap_or(rest.len());
        Some(rest[..end].to_string())
    }
}

fn chm_cache_dir_for(chm_path: &Path) -> PathBuf {
    let canonical = chm_path.canonicalize().unwrap_or_else(|_| chm_path.to_path_buf());
    let norm = strip_unc_prefix(&canonical).replace('\\', "/").to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    get_chm_cache_root().join(&digest[..16])
}

fn read_chm_cache_meta(chm_path: &Path) -> Option<ChmCacheMeta> {
    let meta_path = chm_cache_dir_for(chm_path).join("meta.json");
    let raw = std::fs::read_to_string(meta_path).ok()?;
    let meta: ChmCacheMeta = serde_json::from_str(&raw).ok()?;
    let (size, mtime) = file_size_and_mtime(chm_path);
    if meta.size_bytes == size && meta.modified_ts == mtime {
        Some(meta)
    } else {
        None
    }
}

fn count_extracted_html_files(dir: &Path) -> usize {
    let mut count = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(cur) else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if is_html_file(&p) {
                count += 1;
                if count >= 1 {
                    return count;
                }
            }
        }
    }
    count
}

fn run_external_7z_extract(chm_path: &Path, out_dir: &Path) -> Result<(), String> {
    let candidates = if cfg!(target_os = "windows") {
        vec!["7z.exe", "7za.exe", r"C:\Program Files\7-Zip\7z.exe"]
    } else {
        vec!["7z", "7zz", "7za"]
    };
    let out_arg = format!("-o{}", strip_unc_prefix(out_dir));
    let src_arg = strip_unc_prefix(chm_path);
    for bin in candidates {
        let mut cmd = std::process::Command::new(bin);
        cmd.args(["x", "-y", &out_arg, &src_arg]);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        if let Ok(output) = cmd.output() {
            if output.status.success() && count_extracted_html_files(out_dir) > 0 {
                return Ok(());
            }
        }
    }
    Err("7z extractor not available or extracted no HTML pages".to_string())
}

fn extract_chm_to_dir(chm_path: &Path, out_dir: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(out_dir);
    std::fs::create_dir_all(out_dir)
        .map_err(|e| format!("Failed creating CHM extraction dir: {}", e))?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let out_clean = strip_unc_prefix(out_dir);
        let out_clean = out_clean.trim_end_matches('\\').to_string();
        let src_clean = strip_unc_prefix(chm_path);

        // Primary Windows native extractor: hh.exe -decompile <out_dir> <file.chm>
        let mut cmd = std::process::Command::new("hh.exe");
        cmd.args(["-decompile", &out_clean, &src_clean]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.output();

        if count_extracted_html_files(out_dir) > 0 {
            return Ok(());
        }

        // Retry with a temporary ASCII filename if the CHM path has Unicode/spaces hh.exe struggled with
        let temp_copy = out_dir
            .parent()
            .unwrap_or(out_dir)
            .join("temp_manual.chm");
        if std::fs::copy(chm_path, &temp_copy).is_ok() {
            let temp_clean = strip_unc_prefix(&temp_copy);
            let mut retry_cmd = std::process::Command::new("hh.exe");
            retry_cmd.args(["-decompile", &out_clean, &temp_clean]);
            retry_cmd.creation_flags(CREATE_NO_WINDOW);
            let _ = retry_cmd.output();
            let _ = std::fs::remove_file(&temp_copy);
            if count_extracted_html_files(out_dir) > 0 {
                return Ok(());
            }
        }

        // Secondary fallback: 7-Zip if installed
        if run_external_7z_extract(chm_path, out_dir).is_ok() {
            return Ok(());
        }

        return Err(
            "Failed to decompile CHM file using Windows hh.exe or 7z. Please ensure the .chm file is not corrupted."
                .to_string(),
        );
    }

    #[cfg(not(target_os = "windows"))]
    {
        if run_external_7z_extract(chm_path, out_dir).is_ok() {
            return Ok(());
        }
        let src_arg = strip_unc_prefix(chm_path);
        let out_arg = strip_unc_prefix(out_dir);
        for (bin, args) in [
            ("extract_chmLib", vec![src_arg.as_str(), out_arg.as_str()]),
            ("archmage", vec!["-x", src_arg.as_str(), out_arg.as_str()]),
        ] {
            if let Ok(out) = std::process::Command::new(bin).args(&args).output() {
                if out.status.success() && count_extracted_html_files(out_dir) > 0 {
                    return Ok(());
                }
            }
        }
        Err("CHM extraction on macOS/Linux requires 7z (p7zip) or extract_chmLib (libchm-bin).".to_string())
    }
}

fn collect_extracted_html_paths(root: &Path, out: &mut Vec<PathBuf>) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            if out.len() >= MAX_CHM_PAGES_PER_ARCHIVE {
                return;
            }
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if is_html_file(&p) {
                if let Ok(meta) = entry.metadata() {
                    if meta.len() > 0 && meta.len() <= MAX_SINGLE_HTML_BYTES {
                        out.push(p);
                    }
                }
            }
        }
    }
    out.sort();
}

/// Ensures a `.chm` manual has been decompiled into `.chm_cache/<hash>/pages.ndjson` + `meta.json`.
/// Only re-extracts when the source `.chm` file size or modification timestamp changes.
fn ensure_chm_disk_cache(chm_path: &Path) -> Result<(ChmCacheMeta, PathBuf), String> {
    let cache_dir = chm_cache_dir_for(chm_path);
    let pages_path = cache_dir.join("pages.ndjson");
    if let Some(meta) = read_chm_cache_meta(chm_path) {
        if pages_path.exists() {
            return Ok((meta, pages_path));
        }
    }

    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Failed creating CHM cache dir: {}", e))?;
    let raw_dir = cache_dir.join("raw_extract");
    extract_chm_to_dir(chm_path, &raw_dir)?;

    let toc_map = parse_hhc_toc_map(&raw_dir);
    let mut html_paths = Vec::new();
    collect_extracted_html_paths(&raw_dir, &mut html_paths);

    let tmp_pages = cache_dir.join("pages.ndjson.tmp");
    let file = std::fs::File::create(&tmp_pages)
        .map_err(|e| format!("Failed creating CHM cache pages file: {}", e))?;
    let mut writer = BufWriter::new(file);

    let mut page_count = 0usize;
    let mut chunk_count = 0usize;

    for hp in &html_paths {
        let Ok(bytes) = std::fs::read(hp) else { continue };
        let html_str = decode_document_bytes(&bytes);
        let (parsed_title, clean_text) = html_to_clean_text(&html_str);
        if clean_text.trim().len() < 12 {
            continue;
        }
        let rel = hp
            .strip_prefix(&raw_dir)
            .unwrap_or(hp)
            .to_string_lossy()
            .replace('\\', "/");
        let rel_lower = rel.to_lowercase();
        let toc_title = toc_map.get(&rel_lower).cloned();
        let final_title = match (toc_title, parsed_title) {
            (Some(t), Some(pt)) if !t.to_lowercase().contains(&pt.to_lowercase()) => {
                format!("{} — {}", t, pt)
            }
            (Some(t), _) => t,
            (None, Some(pt)) => pt,
            (None, None) => hp
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Topic")
                .to_string(),
        };

        let page = ChmCachedPage {
            rel_path: rel,
            title: final_title,
            text: clean_text,
        };
        chunk_count += (page.text.chars().count() / CHUNK_TARGET_CHARS).max(1);
        if let Ok(line) = serde_json::to_string(&page) {
            let _ = writer.write_all(line.as_bytes());
            let _ = writer.write_all(b"\n");
            page_count += 1;
        }
    }
    let _ = writer.flush();
    drop(writer);

    let _ = std::fs::rename(&tmp_pages, &pages_path);
    // Remove raw extracted HTML/images/CSS immediately to keep disk usage compact
    let _ = std::fs::remove_dir_all(&raw_dir);

    let (size_bytes, modified_ts) = file_size_and_mtime(chm_path);
    let doc_title = chm_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("CHM Manual")
        .to_string();

    let meta = ChmCacheMeta {
        source_path: strip_unc_prefix(chm_path).replace('\\', "/"),
        size_bytes,
        modified_ts,
        title: doc_title,
        page_count,
        chunk_count,
    };
    let meta_path = cache_dir.join("meta.json");
    if let Ok(meta_json) = serde_json::to_string_pretty(&meta) {
        let _ = std::fs::write(&meta_path, meta_json);
    }

    Ok((meta, pages_path))
}

fn extract_doc_title(path: &Path, content: &str) -> String {
    for line in content.lines().take(15) {
        let t = line.trim();
        if let Some(h) = t.strip_prefix("# ") {
            let clean = h.trim();
            if !clean.is_empty() {
                return clean.to_string();
            }
        }
    }
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Document")
        .to_string()
}

/// Tokenizes technical ASCII identifiers (IPs, ports, hostnames, commands) and CJK unigrams + bigrams.
pub fn tokenize_for_kb(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        let clean = buf.trim_matches(|c: char| c == '.' || c == '-' || c == '_');
        if clean.len() >= 2 {
            let lower = clean.to_lowercase();
            out.push(lower.clone());
            // Also split compound technical tokens (e.g. "vlan-300" -> "vlan", "300"; "silent-interface")
            if lower.contains('-') || lower.contains('_') || lower.contains('/') {
                for part in lower.split(['-', '_', '/']) {
                    if part.len() >= 2 {
                        out.push(part.to_string());
                    }
                }
            }
        }
        buf.clear();
    };

    let flush_cjk = |run: &mut Vec<char>, out: &mut Vec<String>| {
        if run.len() == 1 {
            out.push(run[0].to_string());
        } else if run.len() >= 2 {
            for i in 0..(run.len() - 1) {
                let mut bg = String::with_capacity(6);
                bg.push(run[i]);
                bg.push(run[i + 1]);
                out.push(bg);
            }
            for &ch in run.iter() {
                out.push(ch.to_string());
            }
        }
        run.clear();
    };

    for ch in text.chars() {
        let is_cjk = matches!(
            ch,
            '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{3040}'..='\u{30FF}' | '\u{AC00}'..='\u{D7AF}'
        );
        if is_cjk {
            if !ascii_buf.is_empty() {
                flush_ascii(&mut ascii_buf, &mut tokens);
            }
            cjk_run.push(ch);
        } else if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' || ch == '/' {
            if !cjk_run.is_empty() {
                flush_cjk(&mut cjk_run, &mut tokens);
            }
            ascii_buf.push(ch);
        } else {
            if !ascii_buf.is_empty() {
                flush_ascii(&mut ascii_buf, &mut tokens);
            }
            if !cjk_run.is_empty() {
                flush_cjk(&mut cjk_run, &mut tokens);
            }
        }
    }

    if !ascii_buf.is_empty() {
        flush_ascii(&mut ascii_buf, &mut tokens);
    }
    if !cjk_run.is_empty() {
        flush_cjk(&mut cjk_run, &mut tokens);
    }

    tokens
}

fn append_text_into_index(
    path_str: &str,
    doc_title: &str,
    default_section: &str,
    content: &str,
    chunks: &mut Vec<KbChunk>,
    postings: &mut HashMap<String, Vec<(usize, u32)>>,
) {
    let mut current_section = default_section.to_string();
    let mut buf = String::new();
    let mut buf_start_line = 1usize;

    let flush = |section: &str,
                 text: &mut String,
                 start_line: usize,
                 chunks_out: &mut Vec<KbChunk>,
                 postings_out: &mut HashMap<String, Vec<(usize, u32)>>| {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            let combined_for_index = format!("{} {} {}", doc_title, section, trimmed);
            let tokens = tokenize_for_kb(&combined_for_index);
            let token_len = tokens.len();
            if token_len > 0 {
                let chunk_idx = chunks_out.len();
                let mut tf_local: HashMap<String, u32> = HashMap::new();
                for tok in tokens {
                    *tf_local.entry(tok).or_insert(0) += 1;
                }
                for (tok, tf) in tf_local {
                    postings_out.entry(tok).or_default().push((chunk_idx, tf));
                }
                chunks_out.push(KbChunk {
                    path: path_str.to_string(),
                    doc_title: doc_title.to_string(),
                    section: section.to_string(),
                    text: trimmed.to_string(),
                    start_line,
                    token_len,
                });
            }
        }
        text.clear();
    };

    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = line.trim();
        let is_heading =
            trimmed.starts_with('#') && trimmed.chars().take_while(|&c| c == '#').count() <= 4;

        if is_heading && !buf.trim().is_empty() {
            flush(&current_section, &mut buf, buf_start_line, chunks, postings);
            buf_start_line = line_no;
        }
        if is_heading {
            let h = trimmed.trim_start_matches('#').trim();
            if !h.is_empty() {
                current_section = if default_section != doc_title && !default_section.is_empty() {
                    format!("{} › {}", default_section, h)
                } else {
                    h.to_string()
                };
            }
        }

        if buf.is_empty() {
            buf_start_line = line_no;
        }
        buf.push_str(line);
        buf.push('\n');

        if buf.chars().count() >= CHUNK_TARGET_CHARS {
            flush(&current_section, &mut buf, buf_start_line, chunks, postings);
        }
    }

    if !buf.trim().is_empty() {
        flush(&current_section, &mut buf, buf_start_line, chunks, postings);
    }
}

fn load_or_build_indexed_document(path: &Path) -> Option<Arc<IndexedDocument>> {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let (size_bytes, modified_ts) = file_size_and_mtime(&canonical);

    {
        let cache = runtime_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get(&canonical) {
            let disk_cache_intact = !is_chm_file(&canonical)
                || chm_cache_dir_for(&canonical).join("pages.ndjson").exists();
            if disk_cache_intact
                && entry.size_bytes == size_bytes
                && entry.modified_ts == modified_ts
            {
                return Some(Arc::clone(entry));
            }
        }
    }

    let mut chunks = Vec::new();
    let mut postings: HashMap<String, Vec<(usize, u32)>> = HashMap::new();
    let path_display = strip_unc_prefix(path).replace('\\', "/");

    if is_chm_file(&canonical) {
        let Ok((meta, pages_path)) = ensure_chm_disk_cache(&canonical) else {
            return None;
        };
        let Ok(file) = std::fs::File::open(&pages_path) else {
            return None;
        };
        let reader = BufReader::new(file);
        for line_res in reader.lines() {
            let Ok(line) = line_res else { continue };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(page) = serde_json::from_str::<ChmCachedPage>(trimmed) else {
                continue;
            };
            let virtual_path = format!("{}::{}", path_display, page.rel_path);
            append_text_into_index(
                &virtual_path,
                &meta.title,
                &page.title,
                &page.text,
                &mut chunks,
                &mut postings,
            );
        }
    } else {
        let Ok(bytes) = std::fs::read(&canonical) else {
            return None;
        };
        let decoded = decode_document_bytes(&bytes);
        let (title, content) = if is_html_file(&canonical) {
            let (html_title, clean) = html_to_clean_text(&decoded);
            let t = html_title.unwrap_or_else(|| extract_doc_title(path, &clean));
            (t, clean)
        } else {
            let t = extract_doc_title(path, &decoded);
            (t, decoded)
        };
        append_text_into_index(&path_display, &title, &title, &content, &mut chunks, &mut postings);
    }

    let doc = Arc::new(IndexedDocument {
        size_bytes,
        modified_ts,
        chunks,
        postings,
    });

    let mut cache = runtime_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.insert(canonical, Arc::clone(&doc));
    Some(doc)
}

/// Searches local knowledge base documents (plain text, HTML, and CHM manuals) using
/// cached inverted-index BM25 + exact phrase & heading boosts.
pub fn search_knowledge(query: &str, extra_sources: &[String], top_k: usize) -> Vec<KbSearchHit> {
    let query_tokens = tokenize_for_kb(query);
    if query_tokens.is_empty() {
        return Vec::new();
    }

    let files = collect_all_kb_paths(extra_sources);
    if files.is_empty() {
        return Vec::new();
    }

    let mut docs: Vec<Arc<IndexedDocument>> = Vec::with_capacity(files.len());
    let mut total_chunks = 0usize;
    let mut total_token_len = 0usize;
    for (path, _) in files {
        if let Some(doc) = load_or_build_indexed_document(&path) {
            if !doc.chunks.is_empty() {
                total_chunks += doc.chunks.len();
                total_token_len += doc.chunks.iter().map(|c| c.token_len).sum::<usize>();
                docs.push(doc);
            }
        }
    }

    if total_chunks == 0 {
        return Vec::new();
    }

    let unique_q: Vec<String> = {
        let mut s = HashSet::new();
        query_tokens
            .into_iter()
            .filter(|t| s.insert(t.clone()))
            .collect()
    };

    // Global document frequency across all indexed chunks via postings lengths (O(|Q| * |docs|))
    let mut df_map: HashMap<&str, usize> = HashMap::new();
    for qt in &unique_q {
        let mut df = 0usize;
        for doc in &docs {
            if let Some(list) = doc.postings.get(qt.as_str()) {
                df += list.len();
            }
        }
        df_map.insert(qt.as_str(), df);
    }

    let n_docs = total_chunks as f64;
    let avg_dl = (total_token_len as f64) / n_docs.max(1.0);
    let k1 = 1.5;
    let b = 0.75;
    let query_lower = query.trim().to_lowercase();

    // Accumulate BM25 scores ONLY over chunks that match at least one query token
    let mut scored: Vec<KbSearchHit> = Vec::new();
    for doc in &docs {
        let mut candidate_scores: HashMap<usize, f64> = HashMap::new();
        for qt in &unique_q {
            let Some(list) = doc.postings.get(qt.as_str()) else {
                continue;
            };
            let df = (*df_map.get(qt.as_str()).unwrap_or(&1)).max(1) as f64;
            let idf = ((n_docs - df + 0.5) / (df + 0.5) + 1.0).ln();
            let weight = if qt.chars().count() >= 2 { 1.2 } else { 0.45 };
            for &(chunk_idx, tf_u32) in list {
                let tf = tf_u32 as f64;
                let dl = doc.chunks[chunk_idx].token_len as f64;
                let denom = tf + k1 * (1.0 - b + b * (dl / avg_dl.max(1.0)));
                let contrib = weight * idf * ((tf * (k1 + 1.0)) / denom);
                *candidate_scores.entry(chunk_idx).or_insert(0.0) += contrib;
            }
        }

        for (chunk_idx, mut score) in candidate_scores {
            if score <= 0.0 {
                continue;
            }
            let chunk = &doc.chunks[chunk_idx];
            if query_lower.len() >= 3 && chunk.text.to_lowercase().contains(&query_lower) {
                score *= 1.35;
            }
            if chunk.section.to_lowercase().contains(&query_lower)
                || chunk.doc_title.to_lowercase().contains(&query_lower)
            {
                score *= 1.25;
            }
            scored.push(KbSearchHit {
                path: chunk.path.clone(),
                doc_title: chunk.doc_title.clone(),
                section: chunk.section.clone(),
                snippet: chunk.text.clone(),
                score,
                start_line: chunk.start_line,
            });
        }
    }

    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(top_k.clamp(1, 12));
    scored
}

fn read_chm_page_text(chm_path: &Path, inner_rel_path: &str) -> Result<String, String> {
    let (_meta, pages_path) = ensure_chm_disk_cache(chm_path)?;
    let target_norm = inner_rel_path.trim().replace('\\', "/").to_lowercase();
    let file = std::fs::File::open(&pages_path)
        .map_err(|e| format!("Failed opening CHM cache pages: {}", e))?;
    let reader = BufReader::new(file);

    if target_norm.is_empty() {
        // Return Table of Contents overview when no specific page path is provided
        let mut toc = Vec::new();
        for line_res in reader.lines() {
            let Ok(line) = line_res else { continue };
            if let Ok(page) = serde_json::from_str::<ChmCachedPage>(line.trim()) {
                toc.push(format!("- {} ({})", page.title, page.rel_path));
                if toc.len() >= 200 {
                    break;
                }
            }
        }
        return Ok(toc.join("\n"));
    }

    for line_res in reader.lines() {
        let Ok(line) = line_res else { continue };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(page) = serde_json::from_str::<ChmCachedPage>(trimmed) {
            let rel_lower = page.rel_path.to_lowercase();
            if rel_lower == target_norm || rel_lower.ends_with(&target_norm) {
                return Ok(format!("# {}\n\n{}", page.title, page.text));
            }
        }
    }

    Err(format!(
        "Topic '{}' was not found inside CHM manual '{}'",
        inner_rel_path,
        chm_path.display()
    ))
}

/// Reads lines from a knowledge document safely (supports both plain text/HTML files and
/// virtual CHM paths formatted as `<path/to/manual.chm>::<inner/topic.html>`).
pub fn read_knowledge_document(
    target_path: &str,
    extra_sources: &[String],
    start_line: usize,
    max_lines: usize,
) -> Result<String, String> {
    let allowed = collect_all_kb_paths(extra_sources);

    let text = if let Some((chm_part, inner_part)) = target_path.split_once("::") {
        let normalized_chm = chm_part.trim().replace('\\', "/").to_lowercase();
        let matched = allowed.into_iter().find(|(p, _)| {
            if !is_chm_file(p) {
                return false;
            }
            let disp = strip_unc_prefix(p).replace('\\', "/").to_lowercase();
            let fname = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_lowercase();
            disp == normalized_chm || disp.ends_with(&normalized_chm) || fname == normalized_chm
        });
        let (real_chm, _) = matched.ok_or_else(|| {
            format!(
                "CHM manual '{}' was not found in configured knowledge base directories",
                chm_part
            )
        })?;
        read_chm_page_text(&real_chm, inner_part)?
    } else {
        let normalized_req = target_path.trim().replace('\\', "/").to_lowercase();
        let matched = allowed.into_iter().find(|(p, _)| {
            let disp = strip_unc_prefix(p).replace('\\', "/").to_lowercase();
            let fname = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_lowercase();
            disp == normalized_req || disp.ends_with(&normalized_req) || fname == normalized_req
        });
        let (real_path, _) = matched.ok_or_else(|| {
            format!(
                "Knowledge document '{}' was not found in configured knowledge base directories",
                target_path
            )
        })?;
        if is_chm_file(&real_path) {
            read_chm_page_text(&real_path, "")?
        } else {
            let raw = std::fs::read(&real_path).map_err(|e| {
                format!("Failed reading knowledge document '{}': {}", target_path, e)
            })?;
            let decoded = decode_document_bytes(&raw);
            if is_html_file(&real_path) {
                html_to_clean_text(&decoded).1
            } else {
                decoded
            }
        }
    };

    let from_idx = start_line.saturating_sub(1);
    let count = max_lines.clamp(10, 250);
    let selected: Vec<String> = text
        .lines()
        .enumerate()
        .skip(from_idx)
        .take(count)
        .map(|(idx, line)| format!("{:>4}: {}", idx + 1, line))
        .collect();

    Ok(selected.join("\n"))
}

fn build_kb_doc_info(path: &Path, is_managed: bool) -> KbDocInfo {
    let (size_bytes, modified_ts) = file_size_and_mtime(path);
    let display_path = strip_unc_prefix(path).replace('\\', "/");
    if is_chm_file(path) {
        let cached = read_chm_cache_meta(path);
        let title = cached
            .as_ref()
            .map(|m| m.title.clone())
            .unwrap_or_else(|| {
                path.file_stem()
                    .and_then(|n| n.to_str())
                    .unwrap_or("CHM Manual")
                    .to_string()
            });
        return KbDocInfo {
            path: display_path,
            title,
            size_bytes,
            modified_ts,
            is_managed,
            doc_type: "chm".to_string(),
            page_count: cached.as_ref().map(|m| m.page_count),
            indexed: cached.is_some(),
        };
    }

    // Read only first 4 KB to extract Markdown/HTML title quickly (important for 20MB docs)
    let title = std::fs::File::open(path)
        .ok()
        .and_then(|mut f| {
            use std::io::Read;
            let mut head = vec![0u8; 4096];
            let n = f.read(&mut head).ok()?;
            head.truncate(n);
            let s = decode_document_bytes(&head);
            if is_html_file(path) {
                html_to_clean_text(&s).0
            } else {
                Some(extract_doc_title(path, &s))
            }
        })
        .unwrap_or_else(|| {
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Doc")
                .to_string()
        });

    KbDocInfo {
        path: display_path,
        title,
        size_bytes,
        modified_ts,
        is_managed,
        doc_type: "text".to_string(),
        page_count: None,
        indexed: true,
    }
}

pub fn list_all_kb_documents(extra_sources: &[String]) -> Vec<KbDocInfo> {
    let files = collect_all_kb_paths(extra_sources);
    let mut docs: Vec<KbDocInfo> = files
        .into_iter()
        .map(|(path, is_managed)| build_kb_doc_info(&path, is_managed))
        .collect();
    docs.sort_by(|a, b| b.modified_ts.cmp(&a.modified_ts));
    docs
}

// ============================================================================
// Tauri Commands for Local Knowledge Base Management
// ============================================================================

#[tauri::command]
pub fn get_managed_kb_folder() -> String {
    get_managed_kb_dir().to_string_lossy().replace('\\', "/")
}

#[tauri::command]
pub async fn list_kb_documents(sources: Vec<String>) -> Result<Vec<KbDocInfo>, String> {
    tokio::task::spawn_blocking(move || list_all_kb_documents(&sources))
        .await
        .map_err(|e| format!("KB list task failed: {}", e))
}

#[tauri::command]
pub async fn search_kb(
    query: String,
    sources: Vec<String>,
    top_k: Option<usize>,
) -> Result<Vec<KbSearchHit>, String> {
    tokio::task::spawn_blocking(move || search_knowledge(&query, &sources, top_k.unwrap_or(5)))
        .await
        .map_err(|e| format!("KB search task failed: {}", e))
}

#[tauri::command]
pub fn pick_kb_chm_file() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let ps_cmd = r#"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.OpenFileDialog
$f.Title = "Select CHM Manual"
$f.Filter = "CHM Manuals (*.chm)|*.chm|All Files (*.*)|*.*"
$f.Multiselect = $false
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $f.FileName
}
"#;
        let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-STA", "-Command", ps_cmd]);
        cmd.creation_flags(0x08000000);
        let output = cmd
            .output()
            .map_err(|e| format!("Failed opening CHM file picker: {}", e))?;
        let text = decode_document_bytes(&output.stdout);
        let trimmed = text.trim();
        return Ok(if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        });
    }

    #[cfg(target_os = "macos")]
    {
        let script = r#"POSIX path of (choose file with prompt "Select CHM Manual" of type {"chm"})"#;
        let output = std::process::Command::new("osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("Failed opening CHM file picker: {}", e))?;
        if !output.status.success() {
            return Ok(None);
        }
        let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(if trimmed.is_empty() { None } else { Some(trimmed) });
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(output) = std::process::Command::new("zenity")
            .args([
                "--file-selection",
                "--title=Select CHM Manual",
                "--file-filter=CHM Manuals | *.chm *.CHM",
            ])
            .output()
        {
            if output.status.success() {
                let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
                return Ok(if trimmed.is_empty() { None } else { Some(trimmed) });
            }
            return Ok(None);
        }
        Ok(None)
    }
}

#[tauri::command]
pub async fn import_kb_chm_file(source_path: String) -> Result<KbDocInfo, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(source_path.trim());
        if !src.is_file() || !is_chm_file(&src) {
            return Err("Selected file is not a valid .chm manual".to_string());
        }
        let (size, _) = file_size_and_mtime(&src);
        if size > MAX_CHM_FILE_BYTES {
            return Err("CHM manual exceeds 300 MB size limit".to_string());
        }
        let fname = src
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("manual.chm")
            .to_string();
        let dest = get_managed_kb_dir().join(&fname);
        let src_canon = src.canonicalize().unwrap_or_else(|_| src.clone());
        let dest_canon = dest.canonicalize().unwrap_or_else(|_| dest.clone());
        if src_canon != dest_canon {
            std::fs::copy(&src, &dest)
                .map_err(|e| format!("Failed copying CHM manual into knowledge base: {}", e))?;
        }
        ensure_chm_disk_cache(&dest)?;
        let _ = load_or_build_indexed_document(&dest);
        Ok(build_kb_doc_info(&dest, true))
    })
    .await
    .map_err(|e| format!("CHM import task failed: {}", e))?
}

#[tauri::command]
pub async fn reindex_kb_chm(path: String) -> Result<KbDocInfo, String> {
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(path.trim());
        if !p.is_file() || !is_chm_file(&p) {
            return Err("Target file is not a valid .chm manual".to_string());
        }
        // Invalidate existing disk + runtime cache for clean rebuild
        let cache_dir = chm_cache_dir_for(&p);
        let _ = std::fs::remove_dir_all(&cache_dir);
        if let Ok(canon) = p.canonicalize() {
            let mut cache = runtime_cache().lock().unwrap_or_else(|e| e.into_inner());
            cache.remove(&canon);
        }
        ensure_chm_disk_cache(&p)?;
        let _ = load_or_build_indexed_document(&p);
        let managed_root = get_managed_kb_dir()
            .canonicalize()
            .unwrap_or_else(|_| get_managed_kb_dir());
        let is_managed = p
            .canonicalize()
            .map(|c| c.starts_with(&managed_root))
            .unwrap_or(false);
        Ok(build_kb_doc_info(&p, is_managed))
    })
    .await
    .map_err(|e| format!("CHM reindex task failed: {}", e))?
}

#[tauri::command]
pub fn save_managed_kb_note(filename: String, content: String) -> Result<String, String> {
    let clean_name: String = filename
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric()
                || c == '-'
                || c == '_'
                || c == '.'
                || ('\u{4E00}'..='\u{9FFF}').contains(&c)
            {
                c
            } else {
                '_'
            }
        })
        .collect();
    let final_name = if clean_name.to_lowercase().ends_with(".md")
        || clean_name.to_lowercase().ends_with(".txt")
    {
        clean_name
    } else if clean_name.is_empty() {
        format!("env_note_{}.md", uuid::Uuid::new_v4())
    } else {
        format!("{}.md", clean_name)
    };

    let dest = get_managed_kb_dir().join(&final_name);
    std::fs::write(&dest, content.as_bytes())
        .map_err(|e| format!("Failed saving knowledge note: {}", e))?;
    Ok(dest.to_string_lossy().replace('\\', "/"))
}

#[tauri::command]
pub fn read_managed_kb_note(path: String, sources: Vec<String>) -> Result<String, String> {
    let normalized_req = path.trim().replace('\\', "/").to_lowercase();
    let allowed = collect_all_kb_paths(&sources);
    let (real_path, _) = allowed
        .into_iter()
        .find(|(p, _)| strip_unc_prefix(p).replace('\\', "/").to_lowercase() == normalized_req)
        .ok_or_else(|| "Document not in knowledge base".to_string())?;
    if is_chm_file(&real_path) {
        return read_chm_page_text(&real_path, "");
    }
    let bytes = std::fs::read(&real_path).map_err(|e| format!("Read failed: {}", e))?;
    Ok(decode_document_bytes(&bytes))
}

#[tauri::command]
pub fn delete_managed_kb_note(path: String) -> Result<(), String> {
    let managed_root = get_managed_kb_dir()
        .canonicalize()
        .unwrap_or_else(|_| get_managed_kb_dir());
    let target = PathBuf::from(&path);
    let canonical = target
        .canonicalize()
        .map_err(|e| format!("Invalid note path: {}", e))?;
    if !canonical.starts_with(&managed_root) {
        return Err("Only managed notes inside AITerminal/knowledge can be deleted".to_string());
    }
    if is_chm_file(&canonical) {
        let cache_dir = chm_cache_dir_for(&canonical);
        let _ = std::fs::remove_dir_all(cache_dir);
    }
    {
        let mut cache = runtime_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.remove(&canonical);
    }
    std::fs::remove_file(&canonical).map_err(|e| format!("Failed deleting note: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bilingual_kb_tokenizer_and_chunking() {
        let sample = "# 核心交换机运维手册\n管理地址: 10.0.0.27\n业务 VLAN 300 网关位于 GigabitEthernet1/0/24。";
        let toks = tokenize_for_kb(sample);
        assert!(toks.contains(&"10.0.0.27".to_string()));
        assert!(toks.contains(&"vlan".to_string()));
        assert!(toks.contains(&"300".to_string()));
        assert!(toks.contains(&"交换".to_string()));

        let mut chunks = Vec::new();
        let mut postings = HashMap::new();
        append_text_into_index(
            "manual.md",
            "核心交换机运维手册",
            "核心交换机运维手册",
            sample,
            &mut chunks,
            &mut postings,
        );
        assert_eq!(chunks.len(), 1);
        assert!(postings.contains_key("10.0.0.27"));
    }

    #[test]
    fn test_html_to_clean_text_and_gbk_decoding() {
        let html_utf8 = r#"<html><head><meta charset="gb2312"><title>silent-interface</title><style>body{color:red;}</style></head>
        <body><h1>silent-interface</h1><p>用来禁止接口接收和发送 OSPF 报文。</p>
        <table><tr><th>参数</th><th>说明</th></tr><tr><td>all</td><td>禁止所有接口</td></tr></table>
        <pre>[Sysname-ospf-1] silent-interface GigabitEthernet 1/0/1</pre>
        <script>var hidden = "noise";</script></body></html>"#;

        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode(html_utf8);
        let decoded = decode_document_bytes(&gbk_bytes);
        let (title, clean) = html_to_clean_text(&decoded);

        assert_eq!(title.as_deref(), Some("silent-interface"));
        assert!(clean.contains("用来禁止接口接收和发送 OSPF 报文"));
        assert!(clean.contains("[Sysname-ospf-1] silent-interface GigabitEthernet 1/0/1"));
        assert!(clean.contains("参数 | 说明"));
        assert!(!clean.contains("noise"));
        assert!(!clean.contains("color:red"));
    }

    #[test]
    fn test_hhc_toc_parsing() {
        let hhc = r#"<!DOCTYPE HTML><html><body><ul>
            <li><OBJECT type="text/sitemap"><param name="Name" value="路由协议命令"></OBJECT>
            <ul>
                <li><OBJECT type="text/sitemap"><param name="Name" value="OSPF命令"></OBJECT>
                <ul>
                    <li><OBJECT type="text/sitemap"><param name="Name" value="silent-interface"><param name="Local" value="html\ospf\silent.htm#top"></OBJECT>
                </ul>
            </ul>
        </ul></body></html>"#;
        let mut map = HashMap::new();
        extract_hhc_entries(hhc, &mut map);
        assert_eq!(
            map.get("html/ospf/silent.htm").map(|s| s.as_str()),
            Some("路由协议命令 / OSPF命令 / silent-interface")
        );
    }
}
