use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const SUPPORTED_KB_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "yaml", "yml", "json", "toml", "conf", "cfg", "ini", "csv", "sh",
    "ps1", "rst", "log", "env.example",
];

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MB per document
const MAX_SCAN_FILES: usize = 600;
const CHUNK_TARGET_CHARS: usize = 1100;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KbDocInfo {
    pub path: String,
    pub title: String,
    pub size_bytes: u64,
    pub modified_ts: u64,
    pub is_managed: bool,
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

struct KbChunk {
    path: String,
    doc_title: String,
    section: String,
    text: String,
    start_line: usize,
    tokens: Vec<String>,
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
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let lower_ext = ext.to_lowercase();
        SUPPORTED_KB_EXTENSIONS.contains(&lower_ext.as_str())
    } else {
        fname == "hosts" || fname == "dockerfile" || fname == "makefile"
    }
}

fn collect_files_recursive(root: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 6 || out.len() >= MAX_SCAN_FILES {
        return;
    }
    if root.is_file() {
        if is_supported_kb_file(root) {
            out.push(root.to_path_buf());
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
        if name == "node_modules" || name == ".git" || name == "target" || name == "dist" {
            continue;
        }
        if p.is_dir() {
            collect_files_recursive(&p, depth + 1, out);
        } else if is_supported_kb_file(&p) {
            if let Ok(meta) = entry.metadata() {
                if meta.len() <= MAX_FILE_BYTES {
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
            // Also split compound technical tokens (e.g. "vlan-300" -> "vlan", "300"; "10.0.0.27" -> octets + full IP)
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

fn split_document_into_chunks(path_str: &str, doc_title: &str, content: &str) -> Vec<KbChunk> {
    let mut chunks = Vec::new();
    let mut current_section = doc_title.to_string();
    let mut buf = String::new();
    let mut buf_start_line = 1usize;

    let flush = |section: &str,
                 text: &mut String,
                 start_line: usize,
                 out: &mut Vec<KbChunk>| {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            let combined_for_index = format!("{} {} {}", doc_title, section, trimmed);
            let tokens = tokenize_for_kb(&combined_for_index);
            if !tokens.is_empty() {
                out.push(KbChunk {
                    path: path_str.to_string(),
                    doc_title: doc_title.to_string(),
                    section: section.to_string(),
                    text: trimmed.to_string(),
                    start_line,
                    tokens,
                });
            }
        }
        text.clear();
    };

    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = line.trim();
        let is_heading = trimmed.starts_with('#') && trimmed.chars().take_while(|&c| c == '#').count() <= 4;

        if is_heading && !buf.trim().is_empty() {
            flush(&current_section, &mut buf, buf_start_line, &mut chunks);
            buf_start_line = line_no;
        }
        if is_heading {
            current_section = trimmed.trim_start_matches('#').trim().to_string();
            if current_section.is_empty() {
                current_section = doc_title.to_string();
            }
        }

        if buf.is_empty() {
            buf_start_line = line_no;
        }
        buf.push_str(line);
        buf.push('\n');

        if buf.chars().count() >= CHUNK_TARGET_CHARS {
            flush(&current_section, &mut buf, buf_start_line, &mut chunks);
        }
    }

    if !buf.trim().is_empty() {
        flush(&current_section, &mut buf, buf_start_line, &mut chunks);
    }

    chunks
}

/// Searches local knowledge base documents using BM25 + phrase boost.
pub fn search_knowledge(
    query: &str,
    extra_sources: &[String],
    top_k: usize,
) -> Vec<KbSearchHit> {
    let query_tokens = tokenize_for_kb(query);
    if query_tokens.is_empty() {
        return Vec::new();
    }

    let files = collect_all_kb_paths(extra_sources);
    if files.is_empty() {
        return Vec::new();
    }

    let mut all_chunks = Vec::new();
    for (path, _) in files {
        if let Ok(bytes) = std::fs::read(&path) {
            let content = String::from_utf8_lossy(&bytes);
            let title = extract_doc_title(&path, &content);
            let path_display = path.to_string_lossy().replace('\\', "/");
            let doc_chunks = split_document_into_chunks(&path_display, &title, &content);
            all_chunks.extend(doc_chunks);
        }
    }

    if all_chunks.is_empty() {
        return Vec::new();
    }

    let n_docs = all_chunks.len() as f64;
    let avg_dl = all_chunks.iter().map(|c| c.tokens.len()).sum::<usize>() as f64 / n_docs.max(1.0);

    // Document frequency per query token
    let unique_q: Vec<String> = {
        let mut s = HashSet::new();
        query_tokens
            .into_iter()
            .filter(|t| s.insert(t.clone()))
            .collect()
    };

    let mut df_map: HashMap<String, usize> = HashMap::new();
    for chunk in &all_chunks {
        let chunk_set: HashSet<&str> = chunk.tokens.iter().map(|s| s.as_str()).collect();
        for qt in &unique_q {
            if chunk_set.contains(qt.as_str()) {
                *df_map.entry(qt.clone()).or_insert(0) += 1;
            }
        }
    }

    let k1 = 1.5;
    let b = 0.75;
    let query_lower = query.trim().to_lowercase();

    let mut scored: Vec<KbSearchHit> = Vec::new();
    for chunk in all_chunks {
        let dl = chunk.tokens.len() as f64;
        let mut tf_counts: HashMap<&str, usize> = HashMap::new();
        for tok in &chunk.tokens {
            *tf_counts.entry(tok.as_str()).or_insert(0) += 1;
        }

        let mut score = 0.0;
        for qt in &unique_q {
            let tf = *tf_counts.get(qt.as_str()).unwrap_or(&0) as f64;
            if tf <= 0.0 {
                continue;
            }
            let df = *df_map.get(qt).unwrap_or(&1) as f64;
            let idf = ((n_docs - df + 0.5) / (df + 0.5) + 1.0).ln();
            let weight = if qt.chars().count() >= 2 { 1.2 } else { 0.45 };
            let denom = tf + k1 * (1.0 - b + b * (dl / avg_dl.max(1.0)));
            score += weight * idf * ((tf * (k1 + 1.0)) / denom);
        }

        if score > 0.0 {
            if query_lower.len() >= 3 && chunk.text.to_lowercase().contains(&query_lower) {
                score *= 1.35;
            }
            if chunk.section.to_lowercase().contains(&query_lower)
                || chunk.doc_title.to_lowercase().contains(&query_lower)
            {
                score *= 1.25;
            }
            scored.push(KbSearchHit {
                path: chunk.path,
                doc_title: chunk.doc_title,
                section: chunk.section,
                snippet: chunk.text,
                score,
                start_line: chunk.start_line,
            });
        }
    }

    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(top_k.clamp(1, 12));
    scored
}

/// Reads lines from a knowledge document safely (only permitting files inside configured KB sources or managed KB folder).
pub fn read_knowledge_document(
    target_path: &str,
    extra_sources: &[String],
    start_line: usize,
    max_lines: usize,
) -> Result<String, String> {
    let normalized_req = target_path.trim().replace('\\', "/").to_lowercase();
    let allowed = collect_all_kb_paths(extra_sources);

    let matched = allowed.into_iter().find(|(p, _)| {
        let disp = p.to_string_lossy().replace('\\', "/").to_lowercase();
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

    let raw = std::fs::read(&real_path)
        .map_err(|e| format!("Failed reading knowledge document '{}': {}", target_path, e))?;
    let text = String::from_utf8_lossy(&raw);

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

pub fn list_all_kb_documents(extra_sources: &[String]) -> Vec<KbDocInfo> {
    let files = collect_all_kb_paths(extra_sources);
    let mut docs = Vec::new();
    for (path, is_managed) in files {
        let meta = std::fs::metadata(&path).ok();
        let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified_ts = meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let title = std::fs::read(&path)
            .ok()
            .map(|b| extract_doc_title(&path, &String::from_utf8_lossy(&b)))
            .unwrap_or_else(|| {
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Doc")
                    .to_string()
            });
        docs.push(KbDocInfo {
            path: path.to_string_lossy().replace('\\', "/"),
            title,
            size_bytes,
            modified_ts,
            is_managed,
        });
    }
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
pub fn save_managed_kb_note(filename: String, content: String) -> Result<String, String> {
    let clean_name: String = filename
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' || ('\u{4E00}'..='\u{9FFF}').contains(&c) {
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
        .find(|(p, _)| p.to_string_lossy().replace('\\', "/").to_lowercase() == normalized_req)
        .ok_or_else(|| "Document not in knowledge base".to_string())?;
    let bytes = std::fs::read(&real_path).map_err(|e| format!("Read failed: {}", e))?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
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
        let chunks = split_document_into_chunks("manual.md", "核心交换机运维手册", sample);
        assert_eq!(chunks.len(), 1);
    }
}
