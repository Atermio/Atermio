use encoding_rs::Encoding;
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::ssh_config::current_os_username;

const MAX_XTERMINAL_FILE_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_IMPORTED_GROUP: &str = "Imported";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImportSource {
    #[serde(rename = "securecrt")]
    SecureCrt,
    Xshell,
    Termius,
    #[serde(rename = "mobaxterm")]
    MobaXterm,
    #[serde(rename = "windterm")]
    WindTerm,
    Electerm,
    #[serde(rename = "finalshell")]
    FinalShell,
    #[serde(rename = "xterminal")]
    XTerminal,
}

impl ImportSource {
    pub fn from_str_id(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "securecrt" => Ok(Self::SecureCrt),
            "xshell" => Ok(Self::Xshell),
            "termius" => Ok(Self::Termius),
            "mobaxterm" => Ok(Self::MobaXterm),
            "windterm" => Ok(Self::WindTerm),
            "electerm" => Ok(Self::Electerm),
            "finalshell" => Ok(Self::FinalShell),
            "xterminal" => Ok(Self::XTerminal),
            other => Err(format!("Unsupported import source: {}", other)),
        }
    }

    pub fn tag(self) -> &'static str {
        match self {
            Self::SecureCrt => "securecrt",
            Self::Xshell => "xshell",
            Self::Termius => "termius",
            Self::MobaXterm => "mobaxterm",
            Self::WindTerm => "windterm",
            Self::Electerm => "electerm",
            Self::FinalShell => "finalshell",
            Self::XTerminal => "xterminal",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::SecureCrt => "SecureCRT",
            Self::Xshell => "Xshell",
            Self::Termius => "Termius",
            Self::MobaXterm => "MobaXterm",
            Self::WindTerm => "WindTerm",
            Self::Electerm => "Electerm",
            Self::FinalShell => "FinalShell",
            Self::XTerminal => "XTerminal",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImportedAuthType {
    Password,
    Key,
    Certificate,
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportedConnectionDraft {
    pub id: String,
    pub source: ImportSource,
    pub source_path: String,
    pub name: String,
    pub group: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: ImportedAuthType,
    pub key_path: Option<String>,
    pub cert_path: Option<String>,
    pub tags: Vec<String>,
    pub warnings: Vec<String>,
    pub unsupported_fields: Vec<String>,
    pub duplicate: bool,
    pub importable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportErrorInfo {
    pub source_path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionImportPreview {
    pub source: ImportSource,
    pub total: usize,
    pub importable: usize,
    pub duplicates: usize,
    pub warnings: usize,
    pub errors: Vec<ImportErrorInfo>,
    pub drafts: Vec<ImportedConnectionDraft>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedImportSession {
    pub draft: ImportedConnectionDraft,
    pub password: Option<String>,
}

struct XTerminalSecret {
    password: Option<String>,
}

pub fn preview_import(
    source: ImportSource,
    paths: &[String],
    existing_names: &HashSet<String>,
) -> Result<ConnectionImportPreview, String> {
    let (preview, _) = collect_import(source, paths, existing_names, None)?;
    Ok(preview)
}

pub fn resolve_import_for_apply(
    source: ImportSource,
    paths: &[String],
    selected_ids: &HashSet<String>,
    existing_names: &HashSet<String>,
) -> Result<Vec<ResolvedImportSession>, String> {
    let (preview, mut secrets) = collect_import(source, paths, existing_names, Some(selected_ids))?;
    let mut out = Vec::new();
    for draft in preview.drafts {
        if !selected_ids.contains(&draft.id) || !draft.importable {
            continue;
        }
        let password = secrets.remove(&draft.id).and_then(|s| s.password);
        out.push(ResolvedImportSession { draft, password });
    }
    Ok(out)
}

fn collect_import(
    source: ImportSource,
    paths: &[String],
    existing_names: &HashSet<String>,
    selected_ids: Option<&HashSet<String>>,
) -> Result<(ConnectionImportPreview, HashMap<String, XTerminalSecret>), String> {
    if paths.is_empty() {
        return Err("No import paths were provided".to_string());
    }

    let existing_lower: HashSet<String> = existing_names
        .iter()
        .map(|n| n.trim().to_ascii_lowercase())
        .collect();

    let mut drafts = Vec::new();
    let mut errors = Vec::new();
    let mut secrets = HashMap::new();

    if source == ImportSource::XTerminal {
        collect_xterminal(paths, selected_ids, &mut drafts, &mut errors, &mut secrets);
    } else {
        for raw_path in paths {
            let p = resolve_user_input_path(raw_path);
            match parse_source_path(source, &p) {
                Ok(mut parsed) => drafts.append(&mut parsed),
                Err(msg) => errors.push(ImportErrorInfo {
                    source_path: normalize_path_str(&p),
                    message: msg,
                }),
            }
        }
    }

    for draft in &mut drafts {
        draft.duplicate = existing_lower.contains(&draft.name.trim().to_ascii_lowercase());
        draft.importable &= !draft.host.trim().is_empty() && draft.port > 0;
    }

    let preview = ConnectionImportPreview {
        source,
        total: drafts.len(),
        importable: drafts.iter().filter(|d| d.importable).count(),
        duplicates: drafts.iter().filter(|d| d.duplicate).count(),
        warnings: drafts.iter().map(|d| d.warnings.len()).sum(),
        errors,
        drafts,
    };

    Ok((preview, secrets))
}

fn parse_source_path(
    source: ImportSource,
    path: &Path,
) -> Result<Vec<ImportedConnectionDraft>, String> {
    if !path.exists() {
        return Err(format!("Path does not exist: {}", normalize_path_str(path)));
    }
    match source {
        ImportSource::SecureCrt => parse_securecrt_path(path),
        ImportSource::Xshell => parse_xshell_path(path),
        ImportSource::Termius => parse_termius_path(path),
        ImportSource::MobaXterm => parse_mobaxterm_path(path),
        ImportSource::WindTerm => parse_windterm_path(path),
        ImportSource::Electerm => parse_electerm_path(path),
        ImportSource::FinalShell => parse_finalshell_path(path),
        ImportSource::XTerminal => Err("XTerminal import requires raw JSON content".to_string()),
    }
}

fn parse_termius_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    if !path.is_dir() {
        return parse_termius_file(path);
    }
    let mut drafts = Vec::new();
    visit_files(path, &mut |file| {
        if file
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("json"))
        {
            if let Ok(mut parsed) = parse_termius_file(file) {
                drafts.append(&mut parsed);
            }
        }
        Ok(())
    })?;
    if drafts.is_empty() {
        return Err("No Termius JSON session files found in folder".to_string());
    }
    Ok(drafts)
}

fn parse_mobaxterm_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    if !path.is_dir() {
        return parse_mobaxterm_file(path);
    }
    let mut drafts = Vec::new();
    visit_files(path, &mut |file| {
        let is_candidate = file.extension().is_some_and(|e| {
            e.eq_ignore_ascii_case("mxtsessions") || e.eq_ignore_ascii_case("ini")
        });
        if is_candidate {
            if let Ok(mut parsed) = parse_mobaxterm_file(file) {
                drafts.append(&mut parsed);
            }
        }
        Ok(())
    })?;
    if drafts.is_empty() {
        return Err("No MobaXterm (.mxtsessions / .ini) session files found in folder".to_string());
    }
    Ok(drafts)
}

fn parse_windterm_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    if !path.is_dir() {
        return parse_windterm_file(path);
    }
    let mut drafts = Vec::new();
    visit_files(path, &mut |file| {
        let is_candidate = file
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("sessions") || e.eq_ignore_ascii_case("json"))
            || file
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("user.sessions"));
        if is_candidate {
            if let Ok(mut parsed) = parse_windterm_file(file) {
                drafts.append(&mut parsed);
            }
        }
        Ok(())
    })?;
    if drafts.is_empty() {
        return Err("No WindTerm (.sessions / .json) session files found in folder".to_string());
    }
    Ok(drafts)
}

fn parse_electerm_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    if !path.is_dir() {
        return parse_electerm_file(path);
    }
    let mut drafts = Vec::new();
    visit_files(path, &mut |file| {
        if file
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("json"))
        {
            if let Ok(mut parsed) = parse_electerm_file(file) {
                drafts.append(&mut parsed);
            }
        }
        Ok(())
    })?;
    if drafts.is_empty() {
        return Err("No Electerm bookmarks JSON files found in folder".to_string());
    }
    Ok(drafts)
}

// ==================== Text & Path Helpers ====================

fn current_home_dir() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        let combined = format!("{}{}", drive, path);
        if !combined.trim().is_empty() {
            return Some(PathBuf::from(combined));
        }
    }
    None
}

fn expand_env_vars_in_path(raw: &str) -> String {
    let mut result = raw.to_string();

    // Expand Windows %VAR% references
    let mut search_from = 0usize;
    while let Some(rel_start) = result[search_from..].find('%') {
        let start = search_from + rel_start;
        let after = start + 1;
        if let Some(rel_end) = result[after..].find('%') {
            let end = after + rel_end;
            let var_name = &result[after..end];
            if !var_name.is_empty()
                && var_name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                if let Ok(val) = std::env::var(var_name) {
                    result.replace_range(start..=end, &val);
                    search_from = start + val.len();
                    continue;
                }
            }
            search_from = end + 1;
        } else {
            break;
        }
    }

    // Expand $HOME / ${HOME}
    if result.contains("$HOME") || result.contains("${HOME}") {
        if let Some(home) = current_home_dir() {
            let home_str = home.to_string_lossy().to_string();
            result = result
                .replace("${HOME}", &home_str)
                .replace("$HOME", &home_str);
        }
    }

    result
}

pub(crate) fn resolve_user_input_path(raw: &str) -> PathBuf {
    let cleaned = unquote(raw);
    let expanded = expand_env_vars_in_path(&cleaned);
    let trimmed = expanded.trim();
    if trimmed == "~" {
        if let Some(home) = current_home_dir() {
            return home;
        }
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = current_home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn normalize_path_str(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn decode_text(bytes: &[u8]) -> String {
    if let Some((enc, bom_len)) = Encoding::for_bom(bytes) {
        let (decoded, _, _) = enc.decode(&bytes[bom_len..]);
        return decoded.into_owned();
    }
    // Detect BOM-less UTF-16LE / UTF-16BE (common in Windows Xshell/SecureCRT exports)
    if bytes.len() >= 4 && bytes.len() % 2 == 0 {
        let sample_len = bytes.len().min(512);
        let pairs = sample_len / 2;
        let odd_nuls = (0..pairs).filter(|&i| bytes[i * 2 + 1] == 0).count();
        let even_nuls = (0..pairs).filter(|&i| bytes[i * 2] == 0).count();
        if odd_nuls * 3 >= pairs && even_nuls * 10 < pairs {
            let (decoded, _, _) = encoding_rs::UTF_16LE.decode(bytes);
            return decoded.into_owned();
        }
        if even_nuls * 3 >= pairs && odd_nuls * 10 < pairs {
            let (decoded, _, _) = encoding_rs::UTF_16BE.decode(bytes);
            return decoded.into_owned();
        }
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
            decoded.into_owned()
        }
    }
}

fn read_text_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path)
        .map_err(|e| format!("Failed to read '{}': {}", normalize_path_str(path), e))?;
    Ok(decode_text(&bytes))
}

const MAX_SCAN_DEPTH: usize = 12;

fn visit_files<F>(root: &Path, visit: &mut F) -> Result<(), String>
where
    F: FnMut(&Path) -> Result<(), String>,
{
    visit_files_inner(root, 0, visit)
}

fn visit_files_inner<F>(root: &Path, depth: usize, visit: &mut F) -> Result<(), String>
where
    F: FnMut(&Path) -> Result<(), String>,
{
    if depth > MAX_SCAN_DEPTH {
        return Ok(());
    }
    let read_dir = match fs::read_dir(root) {
        Ok(rd) => rd,
        Err(e) => {
            // Root directory must be readable; unreadable nested subdirectories (e.g., Windows junctions)
            // are skipped gracefully so scanning the rest of the tree succeeds.
            if depth == 0 {
                return Err(format!(
                    "Failed to read directory '{}': {}",
                    normalize_path_str(root),
                    e
                ));
            }
            return Ok(());
        }
    };
    let mut entries: Vec<PathBuf> = read_dir
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .collect();
    entries.sort();
    for path in entries {
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let ft = meta.file_type();
        if ft.is_symlink() {
            // Avoid infinite directory loops and broken Windows junctions
            continue;
        }
        if ft.is_dir() {
            visit_files_inner(&path, depth + 1, visit)?;
        } else if ft.is_file() {
            visit(&path)?;
        }
    }
    Ok(())
}

fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn unquote(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

fn dedupe(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

fn draft_id(draft: &ImportedConnectionDraft) -> String {
    let mut hasher = Sha256::new();
    hasher.update(draft.source.tag().as_bytes());
    hasher.update([0]);
    hasher.update(draft.source_path.as_bytes());
    hasher.update([0]);
    hasher.update(draft.name.as_bytes());
    hasher.update([0]);
    hasher.update(draft.host.as_bytes());
    hasher.update([0]);
    hasher.update(draft.port.to_le_bytes());
    hasher.update([0]);
    hasher.update(draft.username.as_bytes());
    let hex = format!("{:x}", hasher.finalize());
    format!("imp-{}-{}", draft.source.tag(), &hex[..16])
}

fn group_from_segments<'a, I>(segments: I) -> Option<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let cleaned: Vec<String> = segments
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(str::to_string)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.join("/"))
    }
}

fn group_from_path(path: &Path, root: Option<&Path>) -> Option<String> {
    let root = root?;
    let rel = path.strip_prefix(root).ok()?;
    let parent = rel.parent()?;
    let segments: Vec<&str> = parent
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect();
    group_from_segments(segments)
}

fn file_stem(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Imported Session")
        .to_string()
}

fn pick_field(fields: &BTreeMap<String, String>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = fields.get(*k) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn looks_like_secret_key(normalized: &str) -> bool {
    normalized.contains("password")
        || normalized.contains("passphrase")
        || normalized == "passwd"
        || normalized == "secret"
}

fn looks_like_proxy_key(normalized: &str) -> bool {
    normalized.contains("firewall")
        || normalized.contains("proxy")
        || normalized.contains("jumphost")
        || normalized.contains("bastion")
        || normalized.contains("socks")
}

fn is_imported_connection_field(normalized: &str) -> bool {
    matches!(
        normalized,
        "protocolname"
            | "protocol"
            | "hostname"
            | "host"
            | "address"
            | "ssh2hostname"
            | "username"
            | "user"
            | "loginname"
            | "account"
            | "userid"
            | "port"
            | "ssh2port"
            | "sshport"
            | "name"
            | "sessionname"
            | "label"
            | "identityfilename"
            | "identityfilenamev2"
            | "privatekey"
            | "privatekeypath"
            | "keyfile"
            | "keypath"
            | "publickeyfile"
            | "certificatefile"
            | "certificatepath"
            | "certpath"
    )
}

fn pick_json_string(map: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = map.get(*k).and_then(value_as_string) {
            if !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

fn pick_json_u16(map: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> Option<u16> {
    for k in keys {
        if let Some(val) = map.get(*k) {
            if let Some(n) = val.as_u64() {
                if let Ok(p) = u16::try_from(n) {
                    if p > 0 {
                        return Some(p);
                    }
                }
            } else if let Some(s) = val.as_str() {
                if let Ok(p) = s.trim().parse::<u16>() {
                    if p > 0 {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

fn value_as_string(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => None,
    }
}

fn collect_secret_json_keys(
    map: &serde_json::Map<String, serde_json::Value>,
    out: &mut Vec<String>,
) {
    for (k, v) in map {
        if v.is_null() {
            continue;
        }
        if let Some(s) = v.as_str() {
            if s.trim().is_empty() {
                continue;
            }
        }
        let norm = normalize_key(k);
        if looks_like_secret_key(&norm) {
            out.push(k.clone());
        }
    }
}

fn draft_from_fields(
    source: ImportSource,
    path: &Path,
    root: Option<&Path>,
    fields: BTreeMap<String, String>,
    mut warnings: Vec<String>,
    unsupported_fields: Vec<String>,
) -> Result<ImportedConnectionDraft, String> {
    let host = pick_field(&fields, &["hostname", "host", "address", "ssh2hostname"])
        .ok_or_else(|| format!("Missing host in '{}'", normalize_path_str(path)))?;
    let username = pick_field(
        &fields,
        &["username", "user", "loginname", "account", "userid"],
    )
    .unwrap_or_else(current_os_username);
    let raw_port = pick_field(&fields, &["ssh2port", "port", "sshport"]);
    let port = raw_port
        .as_deref()
        .and_then(|v| {
            // SecureCRT INI can store dword ports as 8-digit hex e.g. `00000016`
            if v.len() == 8 && v.chars().all(|c| c.is_ascii_hexdigit()) {
                u16::from_str_radix(v, 16).ok().filter(|&p| p > 0)
            } else {
                v.parse::<u16>().ok().filter(|&p| p > 0)
            }
        })
        .unwrap_or_else(|| {
            if raw_port.is_some() {
                warnings.push("Invalid port; defaulted to 22".to_string());
            }
            22
        });
    let name = pick_field(&fields, &["name", "sessionname", "label"])
        .unwrap_or_else(|| file_stem(path));
    let key_path = pick_field(
        &fields,
        &[
            "identityfilename",
            "identityfilenamev2",
            "privatekey",
            "privatekeypath",
            "keyfile",
            "keypath",
            "publickeyfile",
        ],
    );
    let cert_path = pick_field(&fields, &["certificatefile", "certificatepath", "certpath"]);
    let auth_type = if cert_path.is_some() {
        ImportedAuthType::Certificate
    } else if key_path.is_some() {
        ImportedAuthType::Key
    } else {
        ImportedAuthType::Password
    };

    let mut draft = ImportedConnectionDraft {
        id: String::new(),
        source,
        source_path: normalize_path_str(path),
        name,
        group: group_from_path(path, root).or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string())),
        host,
        port,
        username,
        auth_type,
        key_path,
        cert_path,
        tags: vec![source.tag().to_string()],
        warnings: dedupe(warnings),
        unsupported_fields: dedupe(unsupported_fields),
        duplicate: false,
        importable: true,
    };
    draft.id = draft_id(&draft);
    Ok(draft)
}

// ==================== 1. SecureCRT (.ini / folder / .xml) ====================

fn parse_securecrt_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    if path.is_dir() {
        let mut drafts = Vec::new();
        visit_files(path, &mut |file| {
            let ext = file
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase());
            if ext.as_deref() == Some("xml") {
                if let Ok(mut xml_drafts) = parse_securecrt_xml_file(file) {
                    drafts.append(&mut xml_drafts);
                }
            } else if ext.as_deref() == Some("ini") {
                if let Ok(d) = parse_securecrt_ini_file(file, Some(path)) {
                    drafts.push(d);
                }
            }
            Ok(())
        })?;
        if drafts.is_empty() {
            return Err("No SecureCRT SSH sessions found in folder".to_string());
        }
        return Ok(drafts);
    }
    if path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("xml"))
    {
        return parse_securecrt_xml_file(path);
    }
    parse_securecrt_ini_file(path, None).map(|d| vec![d])
}

fn parse_securecrt_setting(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
        return None;
    }
    // Format: S:"Hostname"=10.0.0.1 or D:"[SSH2] Port"=00000016
    let (lhs, rhs) = trimmed.split_once('=')?;
    let lhs = lhs.trim();
    let key_part = if let Some((_, rest)) = lhs.split_once(':') {
        rest.trim()
    } else {
        lhs
    };
    let clean_key = unquote(key_part);
    let clean_val = rhs.trim().to_string();
    if clean_key.is_empty() || clean_val.is_empty() {
        return None;
    }
    Some((clean_key, clean_val))
}

fn parse_securecrt_ini_file(
    path: &Path,
    root: Option<&Path>,
) -> Result<ImportedConnectionDraft, String> {
    let content = read_text_file(path)?;
    let mut fields = BTreeMap::new();
    let mut warnings = Vec::new();
    let mut unsupported_fields = Vec::new();

    for line in content.lines() {
        let Some((key, raw_value)) = parse_securecrt_setting(line) else {
            continue;
        };
        let normalized = normalize_key(&key);
        if looks_like_secret_key(&normalized) {
            warnings.push("Password was not imported (encrypted)".to_string());
            unsupported_fields.push(key);
            continue;
        }
        if looks_like_proxy_key(&normalized) {
            if raw_value != "None" && raw_value != "00000000" {
                warnings.push("Proxy/firewall setting was not imported".to_string());
                unsupported_fields.push(key);
            }
            continue;
        }
        if is_imported_connection_field(&normalized) {
            fields.insert(normalized, unquote(&raw_value));
        }
    }

    if let Some(proto) = pick_field(&fields, &["protocolname", "protocol"]) {
        if !proto.eq_ignore_ascii_case("ssh2") && !proto.eq_ignore_ascii_case("ssh") {
            return Err(format!("Unsupported SecureCRT protocol: {}", proto));
        }
    }

    draft_from_fields(
        ImportSource::SecureCrt,
        path,
        root,
        fields,
        warnings,
        unsupported_fields,
    )
}

#[derive(Default)]
struct SecureCrtXmlFrame {
    name: String,
    fields: BTreeMap<String, String>,
    warnings: Vec<String>,
    unsupported_fields: Vec<String>,
}

enum SecureCrtXmlCapture {
    Safe(String),
    Secret(String),
    Proxy(String),
    Ignored,
}

fn parse_securecrt_xml_file(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let content = read_text_file(path)?;
    let mut reader = Reader::from_str(&content);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut stack: Vec<SecureCrtXmlFrame> = Vec::new();
    let mut capture: Option<SecureCrtXmlCapture> = None;
    let mut captured_value = String::new();
    let mut drafts = Vec::new();

    loop {
        match reader
            .read_event_into(&mut buf)
            .map_err(|e| format!("Invalid SecureCRT XML: {}", e))?
        {
            Event::Start(ev) if ev.name().as_ref() == b"key" => {
                stack.push(SecureCrtXmlFrame {
                    name: xml_name_attr(&reader, &ev)?.unwrap_or_default(),
                    ..Default::default()
                });
            }
            Event::Start(ev) if matches!(ev.name().as_ref(), b"string" | b"dword") => {
                capture = xml_name_attr(&reader, &ev)?.map(classify_securecrt_xml_field);
                captured_value.clear();
            }
            Event::Empty(ev) if matches!(ev.name().as_ref(), b"string" | b"dword") => {
                if let (Some(frame), Some(field_name)) =
                    (stack.last_mut(), xml_name_attr(&reader, &ev)?)
                {
                    finish_securecrt_xml_field(
                        frame,
                        classify_securecrt_xml_field(field_name),
                        "",
                    );
                }
            }
            Event::Text(ev) => {
                if matches!(capture, Some(SecureCrtXmlCapture::Safe(_))) {
                    let decoded = ev
                        .unescape()
                        .map_err(|e| format!("Invalid XML text: {}", e))?;
                    captured_value.push_str(&decoded);
                }
            }
            Event::CData(ev) => {
                if matches!(capture, Some(SecureCrtXmlCapture::Safe(_))) {
                    let text = String::from_utf8_lossy(ev.as_ref());
                    captured_value.push_str(&text);
                }
            }
            Event::End(ev) if matches!(ev.name().as_ref(), b"string" | b"dword") => {
                if let (Some(frame), Some(field)) = (stack.last_mut(), capture.take()) {
                    finish_securecrt_xml_field(frame, field, captured_value.trim());
                }
                captured_value.clear();
            }
            Event::End(ev) if ev.name().as_ref() == b"key" => {
                if let Some(frame) = stack.pop() {
                    if let Some(draft) = securecrt_xml_frame_to_draft(path, frame, &stack) {
                        drafts.push(draft);
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }

    if drafts.is_empty() {
        return Err("No SSH sessions found in SecureCRT XML export".to_string());
    }
    Ok(drafts)
}

fn xml_name_attr(reader: &Reader<&[u8]>, ev: &BytesStart<'_>) -> Result<Option<String>, String> {
    for attr in ev.attributes() {
        let attr = attr.map_err(|e| format!("Invalid XML attribute: {}", e))?;
        if attr.key.as_ref() == b"name" {
            let val = attr
                .decode_and_unescape_value(reader.decoder())
                .map_err(|e| format!("Invalid XML attribute value: {}", e))?;
            return Ok(Some(val.into_owned()));
        }
    }
    Ok(None)
}

fn classify_securecrt_xml_field(name: String) -> SecureCrtXmlCapture {
    let norm = normalize_key(&name);
    if looks_like_secret_key(&norm) {
        SecureCrtXmlCapture::Secret(name)
    } else if looks_like_proxy_key(&norm) {
        SecureCrtXmlCapture::Proxy(name)
    } else if is_imported_connection_field(&norm) {
        SecureCrtXmlCapture::Safe(name)
    } else {
        SecureCrtXmlCapture::Ignored
    }
}

fn finish_securecrt_xml_field(
    frame: &mut SecureCrtXmlFrame,
    field: SecureCrtXmlCapture,
    value: &str,
) {
    match field {
        SecureCrtXmlCapture::Safe(name) => {
            if !value.is_empty() {
                frame.fields.insert(normalize_key(&name), value.to_string());
            }
        }
        SecureCrtXmlCapture::Secret(name) => {
            if !value.is_empty() {
                frame
                    .warnings
                    .push("Password was not imported (encrypted)".to_string());
                frame.unsupported_fields.push(name);
            }
        }
        SecureCrtXmlCapture::Proxy(name) => {
            if !value.is_empty() && value != "None" && value != "0" {
                frame
                    .warnings
                    .push("Proxy/jump setting was not imported".to_string());
                frame.unsupported_fields.push(name);
            }
        }
        SecureCrtXmlCapture::Ignored => {}
    }
}

fn securecrt_xml_frame_to_draft(
    path: &Path,
    frame: SecureCrtXmlFrame,
    ancestors: &[SecureCrtXmlFrame],
) -> Option<ImportedConnectionDraft> {
    let sessions_idx = ancestors.iter().position(|a| a.name == "Sessions")?;
    if let Some(protocol) = pick_field(&frame.fields, &["protocolname", "protocol"]) {
        if !protocol.eq_ignore_ascii_case("ssh2") && !protocol.eq_ignore_ascii_case("ssh") {
            return None;
        }
    }
    let host = pick_field(&frame.fields, &["hostname", "host"])?;
    let username = pick_field(&frame.fields, &["username", "user"])
        .unwrap_or_else(current_os_username);
    let port = pick_field(&frame.fields, &["ssh2port", "port"])
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(22);
    let name = if frame.name.trim().is_empty() {
        host.clone()
    } else {
        frame.name.trim().to_string()
    };
    let group_segments: Vec<&str> = ancestors[sessions_idx + 1..]
        .iter()
        .map(|a| a.name.as_str())
        .filter(|s| !s.trim().is_empty())
        .collect();
    let group = group_from_segments(group_segments.iter().copied())
        .or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string()));
    let key_path = pick_field(
        &frame.fields,
        &[
            "identityfilename",
            "identityfilenamev2",
            "keyfile",
            "keypath",
        ],
    );
    let cert_path = pick_field(&frame.fields, &["certificatefile", "certificatepath"]);
    let auth_type = if cert_path.is_some() {
        ImportedAuthType::Certificate
    } else if key_path.is_some() {
        ImportedAuthType::Key
    } else {
        ImportedAuthType::Password
    };
    let virtual_name = group_segments
        .iter()
        .copied()
        .chain(std::iter::once(name.as_str()))
        .collect::<Vec<_>>()
        .join("/");

    let mut draft = ImportedConnectionDraft {
        id: String::new(),
        source: ImportSource::SecureCrt,
        source_path: format!("{}:{}", normalize_path_str(path), virtual_name),
        name,
        group,
        host,
        port,
        username,
        auth_type,
        key_path,
        cert_path,
        tags: vec![ImportSource::SecureCrt.tag().to_string()],
        warnings: dedupe(frame.warnings),
        unsupported_fields: dedupe(frame.unsupported_fields),
        duplicate: false,
        importable: true,
    };
    draft.id = draft_id(&draft);
    Some(draft)
}

// ==================== 2. Xshell (.xsh / folder / .xts archive) ====================

fn parse_xshell_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    if path.is_dir() {
        let mut drafts = Vec::new();
        visit_files(path, &mut |file| {
            if file
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("xsh"))
            {
                if let Ok(d) = parse_xshell_file(file, Some(path)) {
                    drafts.push(d);
                }
            } else if file
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("xts"))
            {
                if let Ok(mut archived) = parse_xshell_archive(file) {
                    drafts.append(&mut archived);
                }
            }
            Ok(())
        })?;
        if drafts.is_empty() {
            return Err("No Xshell .xsh or .xts SSH sessions found in folder".to_string());
        }
        return Ok(drafts);
    }
    if path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("xts"))
    {
        return parse_xshell_archive(path);
    }
    parse_xshell_file(path, None).map(|d| vec![d])
}

fn parse_xshell_file(
    path: &Path,
    root: Option<&Path>,
) -> Result<ImportedConnectionDraft, String> {
    let content = read_text_file(path)?;
    parse_xshell_content(&content, path, root)
}

fn parse_plain_kv(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('[')
        || trimmed.starts_with('#')
        || trimmed.starts_with(';')
    {
        return None;
    }
    let (k, v) = trimmed.split_once('=')?;
    let k = k.trim();
    let v = v.trim();
    if k.is_empty() || v.is_empty() {
        return None;
    }
    Some((k.to_string(), unquote(v)))
}

fn parse_xshell_content(
    content: &str,
    path: &Path,
    root: Option<&Path>,
) -> Result<ImportedConnectionDraft, String> {
    let mut fields = BTreeMap::new();
    let mut warnings = Vec::new();
    let mut unsupported_fields = Vec::new();
    let mut current_section = String::new();

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() >= 2 {
            current_section = trimmed[1..trimmed.len() - 1].trim().to_ascii_lowercase();
            continue;
        }
        let Some((key, value)) = parse_plain_kv(trimmed) else {
            continue;
        };
        let norm = normalize_key(&key);
        let in_proxy_section = current_section.contains("proxy")
            || current_section.contains("tunnel")
            || current_section.contains("forwarding");
        if in_proxy_section {
            if !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("none") {
                warnings.push("Proxy/jump setting was not imported".to_string());
                unsupported_fields.push(format!("{}:{}", current_section, key));
            }
            continue;
        }
        if looks_like_secret_key(&norm) {
            warnings.push("Password was not imported (encrypted)".to_string());
            unsupported_fields.push(key);
            continue;
        }
        if looks_like_proxy_key(&norm) {
            if value != "0" && !value.eq_ignore_ascii_case("none") {
                warnings.push("Proxy/jump setting was not imported".to_string());
                unsupported_fields.push(key);
            }
            continue;
        }
        // Only insert if not already set from a primary [CONNECTION] section, or when in primary sections
        let is_primary = current_section.is_empty()
            || current_section == "connection"
            || current_section.starts_with("connection:authentication")
            || current_section == "sessioninfo";
        if is_primary || !fields.contains_key(&norm) {
            fields.insert(norm, value);
        }
    }

    if let Some(protocol) = pick_field(&fields, &["protocol"]) {
        let p_low = protocol.trim().to_ascii_lowercase();
        if !p_low.starts_with("ssh") {
            return Err(format!("Unsupported Xshell protocol: {}", protocol));
        }
    }

    draft_from_fields(
        ImportSource::Xshell,
        path,
        root,
        fields,
        warnings,
        unsupported_fields,
    )
}

fn parse_xshell_archive(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let file = File::open(path)
        .map_err(|e| format!("Failed to open Xshell archive '{}': {}", normalize_path_str(path), e))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("Invalid Xshell .xts archive: {}", e))?;

    let mut drafts = Vec::new();
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read archive entry: {}", e))?;
        if entry.is_dir() {
            continue;
        }
        let entry_path = decode_text(entry.name_raw()).replace('\\', "/");
        if !entry_path.to_ascii_lowercase().ends_with(".xsh") {
            continue;
        }
        let mut bytes = Vec::new();
        entry
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Failed to extract '{}': {}", entry_path, e))?;
        let content = decode_text(&bytes);
        let virtual_path = Path::new(&entry_path);
        if let Ok(mut draft) = parse_xshell_content(&content, virtual_path, None) {
            draft.source_path = format!("{}:{}", normalize_path_str(path), entry_path);
            draft.group = xshell_archive_group(&entry_path)
                .or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string()));
            draft.id = draft_id(&draft);
            drafts.push(draft);
        }
    }

    if drafts.is_empty() {
        return Err("No SSH sessions found in Xshell .xts archive".to_string());
    }
    Ok(drafts)
}

fn xshell_archive_group(entry_path: &str) -> Option<String> {
    let mut parts: Vec<&str> = entry_path.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 1 {
        return None;
    }
    parts.pop(); // remove filename
    // Strip leading Xshell/Sessions prefix if present
    let start = parts
        .iter()
        .position(|p| p.eq_ignore_ascii_case("sessions"))
        .map(|idx| idx + 1)
        .unwrap_or(0);
    group_from_segments(parts[start..].iter().copied())
}

// ==================== 3. Termius (.json) ====================

fn parse_termius_file(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let content = read_text_file(path)?;
    let value: serde_json::Value = serde_json::from_str(&content)
        .map_err(|e| format!("Invalid Termius JSON: {}", e))?;
    let mut drafts = Vec::new();
    collect_termius_drafts(path, &value, None, &mut drafts);
    if drafts.is_empty() {
        return Err("No SSH hosts found in Termius export".to_string());
    }
    Ok(drafts)
}

fn collect_termius_drafts(
    path: &Path,
    value: &serde_json::Value,
    group: Option<String>,
    drafts: &mut Vec<ImportedConnectionDraft>,
) {
    match value {
        serde_json::Value::Object(map) => {
            let next_group = map
                .get("group")
                .or_else(|| map.get("folder"))
                .or_else(|| map.get("folderName"))
                .and_then(value_as_string)
                .or(group);

            if let Some(host) = pick_json_string(map, &["hostname", "host", "address"]) {
                let username = pick_json_string(map, &["username", "user", "login"])
                    .unwrap_or_else(current_os_username);
                let port = pick_json_u16(map, &["port"]).unwrap_or(22);
                let name = pick_json_string(map, &["label", "name", "title"])
                    .unwrap_or_else(|| host.clone());
                let key_path =
                    pick_json_string(map, &["identityFile", "keyPath", "privateKeyPath"]);
                let cert_path = pick_json_string(map, &["certificateFile", "certPath"]);
                let mut warnings = Vec::new();
                let mut unsupported = Vec::new();
                collect_secret_json_keys(map, &mut unsupported);
                if !unsupported.is_empty() {
                    warnings.push("Password was not imported".to_string());
                }
                let auth_type = if cert_path.is_some() {
                    ImportedAuthType::Certificate
                } else if key_path.is_some() {
                    ImportedAuthType::Key
                } else {
                    ImportedAuthType::Password
                };
                let mut draft = ImportedConnectionDraft {
                    id: String::new(),
                    source: ImportSource::Termius,
                    source_path: normalize_path_str(path),
                    name,
                    group: next_group.or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string())),
                    host,
                    port,
                    username,
                    auth_type,
                    key_path,
                    cert_path,
                    tags: vec![ImportSource::Termius.tag().to_string()],
                    warnings: dedupe(warnings),
                    unsupported_fields: dedupe(unsupported),
                    duplicate: false,
                    importable: true,
                };
                draft.id = draft_id(&draft);
                drafts.push(draft);
                return;
            }

            for child in map.values() {
                collect_termius_drafts(path, child, next_group.clone(), drafts);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_termius_drafts(path, item, group.clone(), drafts);
            }
        }
        _ => {}
    }
}

// ==================== 4. MobaXterm (.mxtsessions / .ini) ====================

fn parse_ini_sections(content: &str) -> Vec<(String, Vec<(String, String)>)> {
    let mut sections: Vec<(String, Vec<(String, String)>)> = Vec::new();
    let mut current_name = String::new();
    let mut current_entries: Vec<(String, String)> = Vec::new();

    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            if !current_name.is_empty() || !current_entries.is_empty() {
                sections.push((current_name, std::mem::take(&mut current_entries)));
            }
            current_name = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            current_entries.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    if !current_name.is_empty() || !current_entries.is_empty() {
        sections.push((current_name, current_entries));
    }
    sections
}

fn parse_mobaxterm_file(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let content = read_text_file(path)?;
    let sections = parse_ini_sections(&content);
    let mut drafts = Vec::new();

    for (section_name, entries) in sections {
        if !section_name.starts_with("Bookmarks") {
            continue;
        }
        let sub_rep = entries
            .iter()
            .find(|(k, _)| k == "SubRep")
            .and_then(|(_, v)| group_from_segments(v.split('\\')));

        for (name, value) in &entries {
            if name == "SubRep" || name == "ImgNum" {
                continue;
            }
            if let Some(mut draft) =
                parse_mobaxterm_entry(path, &section_name, name, value, sub_rep.clone())
            {
                draft.id = draft_id(&draft);
                drafts.push(draft);
            }
        }
    }

    if drafts.is_empty() {
        return Err("No SSH bookmarks found in MobaXterm export".to_string());
    }
    Ok(drafts)
}

fn parse_mobaxterm_entry(
    path: &Path,
    section_name: &str,
    name: &str,
    value: &str,
    group: Option<String>,
) -> Option<ImportedConnectionDraft> {
    let body = value.trim().strip_prefix('#')?;
    let (type_marker, rest) = body.split_once('%')?;
    // MobaXterm SSH session type marker starts with 109 (e.g. "109#0")
    if !type_marker.starts_with("109") {
        return None;
    }
    let fields: Vec<&str> = rest.split('%').collect();
    if fields.len() < 3 {
        return None;
    }
    let host = fields[0].trim();
    if host.is_empty() {
        return None;
    }
    let port = fields[1].trim().parse::<u16>().ok().filter(|&p| p > 0).unwrap_or(22);
    let username = fields
        .get(2)
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .unwrap_or("root");

    // Field index 14 sometimes carries a private key path in MobaXterm SSH entries
    let key_path = fields
        .get(14)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !s.starts_with('_'))
        .map(str::to_string);
    let auth_type = if key_path.is_some() {
        ImportedAuthType::Key
    } else {
        ImportedAuthType::Password
    };

    Some(ImportedConnectionDraft {
        id: String::new(),
        source: ImportSource::MobaXterm,
        source_path: format!("{}:{}/{}", normalize_path_str(path), section_name, name),
        name: name.to_string(),
        group: group.or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string())),
        host: host.to_string(),
        port,
        username: username.to_string(),
        auth_type,
        key_path,
        cert_path: None,
        tags: vec![ImportSource::MobaXterm.tag().to_string()],
        warnings: Vec::new(),
        unsupported_fields: Vec::new(),
        duplicate: false,
        importable: true,
    })
}

// ==================== 5. WindTerm (user.sessions) ====================

fn parse_windterm_target(target: &str) -> (String, String) {
    let trimmed = target.trim();
    if let Some((user, host)) = trimmed.rsplit_once('@') {
        (host.trim().to_string(), user.trim().to_string())
    } else {
        (trimmed.to_string(), current_os_username())
    }
}

fn parse_windterm_file(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let content = read_text_file(path)?;
    let values: Vec<serde_json::Value> = serde_json::from_str(&content)
        .map_err(|e| format!("Invalid WindTerm sessions JSON: {}", e))?;
    let mut drafts = Vec::new();

    for value in values {
        let serde_json::Value::Object(map) = value else {
            continue;
        };
        let protocol = pick_json_string(&map, &["session.protocol"]).unwrap_or_default();
        if !protocol.eq_ignore_ascii_case("ssh") {
            continue;
        }
        let target = pick_json_string(&map, &["session.target"]).unwrap_or_default();
        let (host, mut username) = parse_windterm_target(&target);
        if host.is_empty() {
            continue;
        }
        if let Some(u) = pick_json_string(&map, &["session.user", "ssh.user"]) {
            username = u;
        }
        let name = pick_json_string(&map, &["session.label"]).unwrap_or_else(|| host.clone());
        let port = pick_json_u16(&map, &["session.port"]).unwrap_or(22);
        let group = pick_json_string(&map, &["session.group"])
            .and_then(|v| group_from_segments(v.split('>')));
        let key_path = pick_json_string(&map, &["ssh.privateKeyFile", "session.privateKey"]);
        let auth_type = if key_path.is_some() {
            ImportedAuthType::Key
        } else {
            ImportedAuthType::Password
        };

        let mut unsupported = Vec::new();
        collect_secret_json_keys(&map, &mut unsupported);
        let warnings = if unsupported.is_empty() {
            Vec::new()
        } else {
            vec!["Password was not imported".to_string()]
        };

        let mut draft = ImportedConnectionDraft {
            id: String::new(),
            source: ImportSource::WindTerm,
            source_path: normalize_path_str(path),
            name,
            group: group.or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string())),
            host,
            port,
            username,
            auth_type,
            key_path,
            cert_path: None,
            tags: vec![ImportSource::WindTerm.tag().to_string()],
            warnings: dedupe(warnings),
            unsupported_fields: dedupe(unsupported),
            duplicate: false,
            importable: true,
        };
        draft.id = draft_id(&draft);
        drafts.push(draft);
    }

    if drafts.is_empty() {
        return Err("No SSH sessions found in WindTerm export".to_string());
    }
    Ok(drafts)
}

// ==================== 6. Electerm (bookmarks.json) ====================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElectermBookmarksFile {
    #[serde(default)]
    bookmark_groups: Vec<ElectermBookmarkGroup>,
    #[serde(default)]
    bookmarks: Vec<ElectermBookmark>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElectermBookmarkGroup {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    bookmark_ids: Vec<String>,
    #[serde(default)]
    bookmark_group_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElectermBookmark {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    auth_type: String,
    #[serde(default)]
    port: Option<serde_json::Value>,
    #[serde(default, rename = "type")]
    session_type: String,
    #[serde(default)]
    enable_ssh: Option<bool>,
    #[serde(default)]
    use_ssh_agent: bool,
    #[serde(default)]
    password: Option<serde_json::Value>,
    #[serde(default)]
    passphrase: Option<serde_json::Value>,
    #[serde(default)]
    private_key: Option<serde_json::Value>,
    #[serde(default)]
    certificate: Option<serde_json::Value>,
    #[serde(default)]
    proxy: Option<serde_json::Value>,
    #[serde(default)]
    ssh_tunnels: Option<serde_json::Value>,
    #[serde(default)]
    connection_hoppings: Option<serde_json::Value>,
}

fn json_value_non_empty(v: &Option<serde_json::Value>) -> bool {
    match v {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::String(s)) => !s.trim().is_empty(),
        Some(serde_json::Value::Array(a)) => !a.is_empty(),
        Some(serde_json::Value::Object(m)) => !m.is_empty(),
        Some(serde_json::Value::Bool(b)) => *b,
        _ => true,
    }
}

fn json_value_to_port(v: &Option<serde_json::Value>) -> Option<u16> {
    match v {
        Some(serde_json::Value::Number(n)) => n.as_u64().and_then(|u| u16::try_from(u).ok()).filter(|&p| p > 0),
        Some(serde_json::Value::String(s)) => s.trim().parse::<u16>().ok().filter(|&p| p > 0),
        _ => None,
    }
}

fn parse_electerm_file(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let content = read_text_file(path)?;
    let trimmed = content.trim_start();
    let file: ElectermBookmarksFile = if trimmed.starts_with('[') {
        ElectermBookmarksFile {
            bookmark_groups: Vec::new(),
            bookmarks: serde_json::from_str(trimmed)
                .map_err(|e| format!("Invalid Electerm bookmarks JSON: {}", e))?,
        }
    } else {
        serde_json::from_str(trimmed)
            .map_err(|e| format!("Invalid Electerm bookmarks JSON: {}", e))?
    };

    let groups_by_id: HashMap<String, ElectermBookmarkGroup> = file
        .bookmark_groups
        .into_iter()
        .map(|g| (g.id.clone(), g))
        .collect();
    let mut bookmark_to_group = HashMap::new();
    for (gid, grp) in &groups_by_id {
        for bid in &grp.bookmark_ids {
            bookmark_to_group.entry(bid.clone()).or_insert_with(|| gid.clone());
        }
    }

    let mut drafts = Vec::new();
    for bm in file.bookmarks {
        if (!bm.session_type.is_empty() && !bm.session_type.eq_ignore_ascii_case("ssh"))
            || bm.enable_ssh == Some(false)
        {
            continue;
        }
        let host = bm.host.trim().to_string();
        if host.is_empty() {
            continue;
        }
        let name = if bm.title.trim().is_empty() {
            host.clone()
        } else {
            bm.title.trim().to_string()
        };
        let username = if bm.username.trim().is_empty() {
            current_os_username()
        } else {
            bm.username.trim().to_string()
        };
        let group = bookmark_to_group
            .get(&bm.id)
            .and_then(|gid| electerm_group_segments(gid, &groups_by_id))
            .and_then(|segs| group_from_segments(segs.iter().map(String::as_str)))
            .or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string()));

        let mut warnings = Vec::new();
        let mut unsupported = Vec::new();
        if json_value_non_empty(&bm.password) || json_value_non_empty(&bm.passphrase) {
            warnings.push("Password was not imported".to_string());
        }
        if json_value_non_empty(&bm.password) {
            unsupported.push("password".to_string());
        }
        if json_value_non_empty(&bm.passphrase) {
            unsupported.push("passphrase".to_string());
        }
        if json_value_non_empty(&bm.private_key) || json_value_non_empty(&bm.certificate) {
            warnings.push("Inline private key material was not imported".to_string());
            unsupported.push("privateKey".to_string());
        }
        if json_value_non_empty(&bm.proxy) || json_value_non_empty(&bm.connection_hoppings) {
            warnings.push("Proxy/jump setting was not imported".to_string());
            unsupported.push("proxy".to_string());
        }
        if json_value_non_empty(&bm.ssh_tunnels) {
            warnings.push("Port forwarding settings were not imported".to_string());
            unsupported.push("sshTunnels".to_string());
        }

        let auth_type = if bm.auth_type.eq_ignore_ascii_case("agent")
            || (bm.auth_type.trim().is_empty() && bm.use_ssh_agent)
        {
            ImportedAuthType::Agent
        } else {
            ImportedAuthType::Password
        };

        let suffix = if bm.id.is_empty() { name.clone() } else { bm.id };
        let mut draft = ImportedConnectionDraft {
            id: String::new(),
            source: ImportSource::Electerm,
            source_path: format!("{}:{}", normalize_path_str(path), suffix),
            name,
            group,
            host,
            port: json_value_to_port(&bm.port).unwrap_or(22),
            username,
            auth_type,
            key_path: None,
            cert_path: None,
            tags: vec![ImportSource::Electerm.tag().to_string()],
            warnings: dedupe(warnings),
            unsupported_fields: dedupe(unsupported),
            duplicate: false,
            importable: true,
        };
        draft.id = draft_id(&draft);
        drafts.push(draft);
    }

    if drafts.is_empty() {
        return Err("No SSH bookmarks found in Electerm export".to_string());
    }
    drafts.sort_by(|a, b| a.source_path.cmp(&b.source_path));
    Ok(drafts)
}

fn electerm_group_segments(
    group_id: &str,
    groups: &HashMap<String, ElectermBookmarkGroup>,
) -> Option<Vec<String>> {
    let mut child_to_parent: HashMap<&str, &str> = HashMap::new();
    for (pid, grp) in groups {
        for cid in &grp.bookmark_group_ids {
            child_to_parent.entry(cid.as_str()).or_insert(pid.as_str());
        }
    }
    let mut segments = Vec::new();
    let mut visited = HashSet::new();
    let mut current = group_id;
    while visited.insert(current) {
        let grp = groups.get(current)?;
        if !grp.title.trim().is_empty() {
            segments.push(grp.title.trim().to_string());
        }
        let Some(parent) = child_to_parent.get(current) else {
            break;
        };
        current = parent;
    }
    segments.reverse();
    (!segments.is_empty()).then_some(segments)
}

// ==================== 7. FinalShell (conn folder) ====================

#[derive(Deserialize)]
struct FinalShellFolder {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    delete_time: Option<u64>,
}

#[derive(Deserialize)]
struct FinalShellConnection {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    port: Option<serde_json::Value>,
    #[serde(default)]
    user_name: Option<String>,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    conection_type: Option<serde_json::Value>,
    #[serde(default)]
    connection_type: Option<serde_json::Value>,
    #[serde(default)]
    delete_time: Option<u64>,
    #[serde(default)]
    password: Option<serde_json::Value>,
    #[serde(default)]
    secret_key_id: Option<String>,
    #[serde(default)]
    proxy_id: Option<String>,
    #[serde(default)]
    port_forwarding_list: Option<serde_json::Value>,
}

fn finalshell_type_code(val: Option<&serde_json::Value>) -> Option<i64> {
    match val? {
        serde_json::Value::Number(n) => n.as_i64(),
        serde_json::Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn parse_finalshell_path(path: &Path) -> Result<Vec<ImportedConnectionDraft>, String> {
    let mut files = Vec::new();
    if path.is_file() {
        files.push(path.to_path_buf());
    } else if path.is_dir() {
        let conn_root = if path.join("conn").is_dir() {
            path.join("conn")
        } else {
            path.to_path_buf()
        };
        visit_files(&conn_root, &mut |f| {
            files.push(f.to_path_buf());
            Ok(())
        })?;
    } else {
        return Err("FinalShell import expects the FinalShell 'conn' folder or a *_connect_config.json file".to_string());
    }

    let mut folders = HashMap::new();
    for f in files.iter().filter(|p| {
        p.file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("folder.json"))
    }) {
        if let Ok(text) = read_text_file(f) {
            if let Ok(folder) = serde_json::from_str::<FinalShellFolder>(&text) {
                let id = folder.id.as_deref().unwrap_or("").trim().to_string();
                if folder.delete_time.unwrap_or(0) == 0 && !id.is_empty() {
                    folders.insert(id, folder);
                }
            }
        }
    }

    let mut drafts = Vec::new();
    for f in files.iter().filter(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.to_ascii_lowercase().ends_with("_connect_config.json"))
    }) {
        let Ok(text) = read_text_file(f) else {
            continue;
        };
        let Ok(conn) = serde_json::from_str::<FinalShellConnection>(&text) else {
            continue;
        };
        let conn_type = finalshell_type_code(conn.conection_type.as_ref())
            .or_else(|| finalshell_type_code(conn.connection_type.as_ref()));
        if conn.delete_time.unwrap_or(0) != 0 || conn_type != Some(100) {
            continue;
        }
        let host = conn.host.as_deref().unwrap_or("").trim().to_string();
        if host.is_empty() {
            continue;
        }
        let raw_name = conn.name.as_deref().unwrap_or("").trim();
        let name = if raw_name.is_empty() {
            host.clone()
        } else {
            raw_name.to_string()
        };
        let username = conn
            .user_name
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .map(str::to_string)
            .unwrap_or_else(current_os_username);
        let group = conn
            .parent_id
            .as_deref()
            .and_then(|pid| finalshell_group_segments(pid, &folders))
            .and_then(|segs| group_from_segments(segs.iter().map(String::as_str)))
            .or_else(|| Some(DEFAULT_IMPORTED_GROUP.to_string()));

        let mut warnings = Vec::new();
        let mut unsupported = Vec::new();
        if json_value_non_empty(&conn.password) {
            warnings.push("Password was not imported (encrypted)".to_string());
            unsupported.push("password".to_string());
        }
        if conn
            .secret_key_id
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty())
        {
            warnings.push("Private key reference was not imported".to_string());
            unsupported.push("secret_key_id".to_string());
        }
        if conn
            .proxy_id
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty() && v != "0")
        {
            warnings.push("Proxy/jump setting was not imported".to_string());
            unsupported.push("proxy_id".to_string());
        }
        if json_value_non_empty(&conn.port_forwarding_list) {
            warnings.push("Port forwarding settings were not imported".to_string());
            unsupported.push("port_forwarding_list".to_string());
        }

        let mut draft = ImportedConnectionDraft {
            id: String::new(),
            source: ImportSource::FinalShell,
            source_path: normalize_path_str(f),
            name,
            group,
            host,
            port: json_value_to_port(&conn.port).unwrap_or(22),
            username,
            auth_type: ImportedAuthType::Password,
            key_path: None,
            cert_path: None,
            tags: vec![ImportSource::FinalShell.tag().to_string()],
            warnings: dedupe(warnings),
            unsupported_fields: dedupe(unsupported),
            duplicate: false,
            importable: true,
        };
        draft.id = draft_id(&draft);
        drafts.push(draft);
    }

    if drafts.is_empty() {
        return Err("No SSH connections found in FinalShell conn directory".to_string());
    }
    Ok(drafts)
}

fn finalshell_group_segments(
    parent_id: &str,
    folders: &HashMap<String, FinalShellFolder>,
) -> Option<Vec<String>> {
    if parent_id.trim().is_empty() || matches!(parent_id, "root" | "0") {
        return None;
    }
    let mut segments = Vec::new();
    let mut visited = HashSet::new();
    let mut current = parent_id;
    while visited.insert(current) {
        let folder = folders.get(current)?;
        if let Some(fname) = folder.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            segments.push(fname.to_string());
        }
        let Some(pid) = folder.parent_id.as_deref() else {
            break;
        };
        if pid.trim().is_empty() || matches!(pid, "root" | "0") {
            break;
        }
        current = pid;
    }
    segments.reverse();
    (!segments.is_empty()).then_some(segments)
}

// ==================== 8. XTerminal (SSH.txt + PEM keys) ====================

struct XTerminalRecord {
    draft: ImportedConnectionDraft,
    password: Option<String>,
}

fn read_xterminal_file(path: &Path) -> Result<String, String> {
    let meta = path
        .metadata()
        .map_err(|_| "Unreadable file".to_string())?;
    if !meta.is_file() || meta.len() > MAX_XTERMINAL_FILE_BYTES {
        return Err("File is unreadable or exceeds 16 MB limit".to_string());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
    File::open(path)
        .and_then(|f| f.take(MAX_XTERMINAL_FILE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| "Failed to read file".to_string())?;
    if bytes.len() as u64 > MAX_XTERMINAL_FILE_BYTES {
        return Err("File exceeds 16 MB limit".to_string());
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| "XTerminal export files must be UTF-8".to_string())?;
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

fn collect_xterminal(
    paths: &[String],
    selected_ids: Option<&HashSet<String>>,
    drafts: &mut Vec<ImportedConnectionDraft>,
    errors: &mut Vec<ImportErrorInfo>,
    secrets: &mut HashMap<String, XTerminalSecret>,
) {
    let mut key_files: Vec<PathBuf> = Vec::new();
    let mut records: Vec<XTerminalRecord> = Vec::new();

    // Expand directories into candidate XTerminal text/key files
    let mut expanded_files: Vec<PathBuf> = Vec::new();
    for raw_path in paths {
        let resolved = resolve_user_input_path(raw_path);
        if !resolved.exists() {
            errors.push(ImportErrorInfo {
                source_path: normalize_path_str(&resolved),
                message: format!("Path does not exist: {}", normalize_path_str(&resolved)),
            });
            continue;
        }
        if resolved.is_dir() {
            let mut found_in_dir = Vec::new();
            if let Err(msg) = visit_files(&resolved, &mut |f| {
                if let Ok(meta) = f.metadata() {
                    if meta.is_file() && meta.len() <= MAX_XTERMINAL_FILE_BYTES {
                        let ext = f
                            .extension()
                            .and_then(|e| e.to_str())
                            .map(|s| s.to_ascii_lowercase())
                            .unwrap_or_default();
                        let fname = f
                            .file_name()
                            .and_then(|n| n.to_str())
                            .map(|s| s.to_ascii_lowercase())
                            .unwrap_or_default();
                        if matches!(ext.as_str(), "txt" | "pem" | "key" | "ppk")
                            || fname.starts_with("id_")
                            || fname == "ssh"
                            || fname.starts_with("ssh.")
                        {
                            found_in_dir.push(f.to_path_buf());
                        }
                    }
                }
                Ok(())
            }) {
                errors.push(ImportErrorInfo {
                    source_path: normalize_path_str(&resolved),
                    message: msg,
                });
            } else if found_in_dir.is_empty() {
                errors.push(ImportErrorInfo {
                    source_path: normalize_path_str(&resolved),
                    message: "No XTerminal SSH export files (.txt / key files) found in folder"
                        .to_string(),
                });
            } else {
                expanded_files.append(&mut found_in_dir);
            }
        } else {
            expanded_files.push(resolved);
        }
    }

    for file_path in &expanded_files {
        let path_str = normalize_path_str(file_path);
        let text = match read_xterminal_file(file_path) {
            Ok(t) => t,
            Err(msg) => {
                errors.push(ImportErrorInfo {
                    source_path: path_str,
                    message: msg,
                });
                continue;
            }
        };
        if text.lines().next().is_some_and(|l| {
            l.starts_with("-----BEGIN ") && l.ends_with("PRIVATE KEY-----")
        }) {
            key_files.push(file_path.clone());
            continue;
        }
        for (idx, raw_line) in text.lines().enumerate() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
                continue;
            }
            match parse_xterminal_record(&path_str, idx + 1, line, selected_ids) {
                Some(rec) => records.push(rec),
                None => errors.push(ImportErrorInfo {
                    source_path: path_str.clone(),
                    message: format!("Invalid or unsupported XTerminal SSH row {}", idx + 1),
                }),
            }
        }
    }

    let single_key = records
        .iter()
        .filter(|r| r.draft.auth_type == ImportedAuthType::Key)
        .count()
        == 1;

    for XTerminalRecord {
        mut draft,
        password,
    } in records
    {
        let selected = selected_ids.is_some_and(|ids| ids.contains(&draft.id));
        match draft.auth_type {
            ImportedAuthType::Password => {
                if selected {
                    secrets.insert(draft.id.clone(), XTerminalSecret { password });
                }
            }
            ImportedAuthType::Key => {
                let matched_file = match draft.key_path.as_deref() {
                    Some(kp) => {
                        let base = kp.rsplit(['/', '\\']).next().unwrap_or(kp);
                        let mut matches = key_files
                            .iter()
                            .filter(|f| f.file_name().is_some_and(|n| n == base));
                        matches.next().filter(|_| matches.next().is_none())
                    }
                    None if single_key && key_files.len() == 1 => key_files.first(),
                    None => None,
                };
                if let Some(f) = matched_file {
                    draft.key_path = Some(normalize_path_str(f));
                }
                if draft.key_path.is_some() {
                    if matched_file.is_none() {
                        draft.warnings.push(
                            "Key path referenced from export; verify local path exists".to_string(),
                        );
                    }
                } else {
                    draft.importable = false;
                    draft
                        .warnings
                        .push("Private key file was not selected".to_string());
                }
            }
            _ => {}
        }
        drafts.push(draft);
    }
}

fn parse_xterminal_record(
    path: &str,
    line_num: usize,
    line: &str,
    selected_ids: Option<&HashSet<String>>,
) -> Option<XTerminalRecord> {
    let mut fields = parse_xterminal_fields(line)?;
    let get = |k: &str| fields.get(k).map(String::as_str);

    let proto = get("protocol").or_else(|| get("type"));
    if proto.is_some_and(|v| !v.eq_ignore_ascii_case("ssh")) {
        return None;
    }
    let auth = get("authType").or_else(|| get("auth"));
    let auth_type = match auth {
        Some("password" | "askEveryTime") => ImportedAuthType::Password,
        Some("privateKey" | "identity") => ImportedAuthType::Key,
        None if proto.is_some() => ImportedAuthType::Password,
        _ => return None,
    };

    let host = get("host")?.trim();
    if host.is_empty() || host.chars().any(char::is_whitespace) || host.contains(['/', '@']) {
        return None;
    }
    let username = get("user").or_else(|| get("username"))?.trim();
    if username.is_empty() {
        return None;
    }
    let port = get("port").map_or(Some(22u16), |p| p.parse::<u16>().ok())?;
    if port == 0 {
        return None;
    }
    let name = get("title")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(host);
    let key_path = if auth_type == ImportedAuthType::Key {
        get("privateKey")
            .filter(|v| !v.is_empty() && !v.starts_with("-----BEGIN "))
            .map(str::to_string)
    } else {
        None
    };

    let mut draft = ImportedConnectionDraft {
        id: String::new(),
        source: ImportSource::XTerminal,
        source_path: path.replace('\\', "/"),
        name: name.to_string(),
        group: Some(DEFAULT_IMPORTED_GROUP.to_string()),
        host: host.to_string(),
        port,
        username: username.to_string(),
        auth_type,
        key_path,
        cert_path: None,
        tags: vec![ImportSource::XTerminal.tag().to_string()],
        warnings: Vec::new(),
        unsupported_fields: Vec::new(),
        duplicate: false,
        importable: true,
    };
    draft.id = format!("{}:{}:{}", draft_id(&draft), line_num, port);

    let password = if selected_ids.is_some_and(|ids| ids.contains(&draft.id)) {
        match auth {
            Some("askEveryTime") => None,
            _ if auth_type == ImportedAuthType::Password => {
                fields.remove("password").or_else(|| fields.remove("pass"))
            }
            _ => None,
        }
        .filter(|s| !s.is_empty())
    } else {
        None
    };

    Some(XTerminalRecord { draft, password })
}

fn parse_xterminal_fields(mut line: &str) -> Option<HashMap<String, String>> {
    let mut map = HashMap::new();
    while !line.is_empty() {
        let (key, rest) = line.split_once('=')?;
        if key.is_empty()
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return None;
        }
        let (val, remainder) = if let Some(quoted) = rest.strip_prefix('"') {
            let mut chars = quoted.char_indices().peekable();
            let end = loop {
                let (idx, ch) = chars.next()?;
                match ch {
                    '"' => break idx,
                    '\\' if chars
                        .peek()
                        .is_some_and(|(_, next)| matches!(next, '"' | '\\')) =>
                    {
                        chars.next();
                    }
                    _ => {}
                }
            };
            let rem = &quoted[end + 1..];
            if rem.chars().next().is_some_and(|c| !c.is_whitespace()) {
                return None;
            }
            let mut decoded = String::with_capacity(end);
            let mut inner = quoted[..end].chars().peekable();
            while let Some(ch) = inner.next() {
                if ch == '\\' && inner.peek().is_some_and(|n| matches!(n, '"' | '\\')) {
                    decoded.push(inner.next()?);
                } else {
                    decoded.push(ch);
                }
            }
            (decoded, rem)
        } else {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            (rest[..end].to_string(), &rest[end..])
        };
        if map.insert(key.to_string(), val).is_some() {
            return None;
        }
        line = remainder.trim_start();
    }
    Some(map)
}

// ==================== Tauri Commands ====================

#[tauri::command]
pub fn preview_third_party_import(
    source: String,
    paths: Vec<String>,
    existing_names: Vec<String>,
) -> Result<ConnectionImportPreview, String> {
    let src = ImportSource::from_str_id(&source)?;
    let existing: HashSet<String> = existing_names.into_iter().collect();
    preview_import(src, &paths, &existing)
}

#[tauri::command]
pub fn resolve_third_party_import_apply(
    source: String,
    paths: Vec<String>,
    selected_ids: Vec<String>,
    existing_names: Vec<String>,
) -> Result<Vec<ResolvedImportSession>, String> {
    let src = ImportSource::from_str_id(&source)?;
    let selected: HashSet<String> = selected_ids.into_iter().collect();
    let existing: HashSet<String> = existing_names.into_iter().collect();
    resolve_import_for_apply(src, &paths, &selected, &existing)
}

#[tauri::command]
pub async fn pick_import_paths(
    app: tauri::AppHandle,
    mode: String,
    title: Option<String>,
    filter: Option<String>,
) -> Result<Vec<String>, String> {
    let dialog_title = title.unwrap_or_else(|| "Select Import Source".to_string());
    let owner = crate::native_dialog::owner_hwnd_from_app(&app);
    if mode.eq_ignore_ascii_case("folder") {
        let picked = crate::native_dialog::pick_folder(owner, dialog_title).await?;
        Ok(picked.into_iter().collect())
    } else {
        let allow_multi = mode.eq_ignore_ascii_case("files");
        crate::native_dialog::pick_open_files(owner, dialog_title, filter, allow_multi).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn imports_all_eight_third_party_formats() {
        let dir = std::env::temp_dir().join(format!("aiterm-imp-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 1. SecureCRT INI + XML
        let scrt_ini = dir.join("prod.ini");
        fs::write(
            &scrt_ini,
            "S:\"Protocol Name\"=SSH2\nS:\"Hostname\"=10.1.1.10\nS:\"Username\"=ops\nD:\"[SSH2] Port\"=00000016\nS:\"Password V2\"=02:abc\n",
        )
        .unwrap();
        let scrt_prev = preview_import(
            ImportSource::SecureCrt,
            &[scrt_ini.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(scrt_prev.drafts.len(), 1);
        assert_eq!(scrt_prev.drafts[0].host, "10.1.1.10");
        assert_eq!(scrt_prev.drafts[0].port, 22);

        // 2. Xshell .xsh & .xts
        let xts_path = dir.join("export.xts");
        {
            let f = File::create(&xts_path).unwrap();
            let mut z = zip::ZipWriter::new(f);
            let options = zip::write::SimpleFileOptions::default();
            z.start_file("Xshell/Sessions/Cloud/web1.xsh", options).unwrap();
            z.write_all(b"[CONNECTION]\nProtocol=SSH\nHost=10.2.2.20\nPort=2222\n[CONNECTION:AUTHENTICATION]\nUserName=deploy\n")
                .unwrap();
            z.finish().unwrap();
        }
        let xsh_prev = preview_import(
            ImportSource::Xshell,
            &[xts_path.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(xsh_prev.drafts.len(), 1);
        assert_eq!(xsh_prev.drafts[0].group.as_deref(), Some("Cloud"));
        assert_eq!(xsh_prev.drafts[0].port, 2222);

        // 3. Termius JSON
        let termius_path = dir.join("termius.json");
        fs::write(
            &termius_path,
            r#"{"groups":[{"group":"Edge","hosts":[{"label":"Edge-1","address":"10.3.3.30","port":22,"username":"admin"}]}]}"#,
        )
        .unwrap();
        let t_prev = preview_import(
            ImportSource::Termius,
            &[termius_path.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(t_prev.drafts.len(), 1);
        assert_eq!(t_prev.drafts[0].name, "Edge-1");

        // 4. MobaXterm
        let moba_path = dir.join("bookmarks.mxtsessions");
        fs::write(
            &moba_path,
            "[Bookmarks]\nSubRep=Prod\\DB\nPrimary=#109#0%10.4.4.40%2200%postgres%%-1%-1%%%%%\n",
        )
        .unwrap();
        let m_prev = preview_import(
            ImportSource::MobaXterm,
            &[moba_path.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(m_prev.drafts.len(), 1);
        assert_eq!(m_prev.drafts[0].group.as_deref(), Some("Prod/DB"));
        assert_eq!(m_prev.drafts[0].port, 2200);

        // 5. WindTerm
        let wind_path = dir.join("user.sessions");
        fs::write(
            &wind_path,
            r#"[{"session.protocol":"SSH","session.label":"Worker-1","session.target":"ubuntu@10.5.5.50","session.port":22,"session.group":"K8s>Workers"}]"#,
        )
        .unwrap();
        let w_prev = preview_import(
            ImportSource::WindTerm,
            &[wind_path.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(w_prev.drafts.len(), 1);
        assert_eq!(w_prev.drafts[0].group.as_deref(), Some("K8s/Workers"));

        // 6. Electerm
        let elec_path = dir.join("bookmarks.json");
        fs::write(
            &elec_path,
            r#"{"bookmarkGroups":[{"id":"g1","title":"Staging","bookmarkIds":["b1"]}],"bookmarks":[{"id":"b1","title":"Stage API","host":"10.6.6.60","port":22,"username":"ci","type":"ssh","authType":"agent"}]}"#,
        )
        .unwrap();
        let e_prev = preview_import(
            ImportSource::Electerm,
            &[elec_path.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(e_prev.drafts.len(), 1);
        assert_eq!(e_prev.drafts[0].auth_type, ImportedAuthType::Agent);
        assert_eq!(e_prev.drafts[0].group.as_deref(), Some("Staging"));

        // 7. FinalShell
        let fs_dir = dir.join("finalshell").join("conn");
        fs::create_dir_all(&fs_dir).unwrap();
        fs::write(
            fs_dir.join("folder.json"),
            r#"{"id":"f1","name":"Aliyun","parent_id":"root","delete_time":0}"#,
        )
        .unwrap();
        fs::write(
            fs_dir.join("gw_connect_config.json"),
            r#"{"name":"Gateway","host":"10.7.7.70","port":22,"user_name":"root","parent_id":"f1","conection_type":100,"delete_time":0}"#,
        )
        .unwrap();
        let fs_prev = preview_import(
            ImportSource::FinalShell,
            &[dir.join("finalshell").to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(fs_prev.drafts.len(), 1);
        assert_eq!(fs_prev.drafts[0].group.as_deref(), Some("Aliyun"));

        // 8. XTerminal
        let xt_path = dir.join("SSH.txt");
        fs::write(
            &xt_path,
            "host=10.8.8.80 user=deploy port=2202 authType=password password=\"sec\\\"ret\" title=\"XTerm Node\"\n",
        )
        .unwrap();
        let xt_prev = preview_import(
            ImportSource::XTerminal,
            &[xt_path.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(xt_prev.drafts.len(), 1);
        assert_eq!(xt_prev.drafts[0].name, "XTerm Node");
        let resolved = resolve_import_for_apply(
            ImportSource::XTerminal,
            &[xt_path.to_string_lossy().to_string()],
            &HashSet::from([xt_prev.drafts[0].id.clone()]),
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(resolved[0].password.as_deref(), Some("sec\"ret"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_directory_scanning_and_parser_fixes() {
        let dir = std::env::temp_dir().join(format!(
            "aiterminal_import_dir_fix_{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();

        // 1. MobaXterm inside a directory + quoted path
        let moba_dir = dir.join("moba_folder");
        fs::create_dir_all(&moba_dir).unwrap();
        fs::write(
            moba_dir.join("prod.mxtsessions"),
            "[Bookmarks]\nSubRep=\nImgNum=42\nWeb01=#109#0%10.10.0.5%22%ubuntu%%-1%-1%%%%%0%0%0%%%-1%0%0%0%%1080%%0%0%1#MobaFont%10%0%0%-1%15%236,236,236%30,30,30%180,180,192%0%-1%0%%xterm%-1%-1%_Std_Colors_0_%80%24%0%1%-1%<none>%%0#0#\n",
        )
        .unwrap();
        let quoted_moba_dir = format!("\"{}\"", moba_dir.to_string_lossy());
        let moba_prev = preview_import(
            ImportSource::MobaXterm,
            &[quoted_moba_dir],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(moba_prev.drafts.len(), 1);
        assert_eq!(moba_prev.drafts[0].host, "10.10.0.5");

        // 2. Xshell with [CONNECTION:PROXY], Protocol=SSH2, and BOM-less UTF-16LE
        let xsh_dir = dir.join("xshell_folder");
        fs::create_dir_all(&xsh_dir).unwrap();
        let xsh_text = "[CONNECTION]\r\nProtocol=SSH2\r\nHost=10.20.30.40\r\nPort=2222\r\n[CONNECTION:AUTHENTICATION]\r\nUserName=ops\r\n[CONNECTION:PROXY]\r\nHost=192.168.99.99\r\nPort=1080\r\n";
        let utf16_bytes: Vec<u8> = xsh_text
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        fs::write(xsh_dir.join("edge.xsh"), utf16_bytes).unwrap();
        let xsh_prev = preview_import(
            ImportSource::Xshell,
            &[xsh_dir.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(xsh_prev.drafts.len(), 1);
        assert_eq!(xsh_prev.drafts[0].host, "10.20.30.40");
        assert_eq!(xsh_prev.drafts[0].port, 2222);
        assert_eq!(xsh_prev.drafts[0].username, "ops");

        // 3. FinalShell with uppercase filename suffix, null fields, and string connection_type
        let fs_dir = dir.join("fs_null_safe");
        fs::create_dir_all(&fs_dir).unwrap();
        fs::write(
            fs_dir.join("Node_Connect_Config.JSON"),
            r#"{"name":null,"host":"10.99.88.77","port":"2200","user_name":"admin","connection_type":"100","delete_time":null}"#,
        )
        .unwrap();
        let fs_prev = preview_import(
            ImportSource::FinalShell,
            &[fs_dir.to_string_lossy().to_string()],
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(fs_prev.drafts.len(), 1);
        assert_eq!(fs_prev.drafts[0].host, "10.99.88.77");
        assert_eq!(fs_prev.drafts[0].port, 2200);

        let _ = fs::remove_dir_all(&dir);
    }
}
