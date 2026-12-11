use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

const MAX_PROXY_JUMP_DEPTH: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigProxyHop {
    pub alias: String,
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub hostname: String,
    pub user: Option<String>,
    pub port: u16,
    pub identity_file: Option<String>,
    pub forward_x11: bool,
    pub forward_agent: bool,
    pub connect_timeout: Option<u64>,
    pub proxy_chain: Vec<SshConfigProxyHop>,
    pub jump_host: Option<String>,
    pub proxy_command: Option<String>,
    pub remote_command: Option<String>,
    pub remote_command_defined: bool,
    pub matched_by_match_block: bool,
    pub source_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigParseResult {
    pub config_path: String,
    pub exists: bool,
    pub included_files: Vec<String>,
    pub hosts: Vec<SshConfigHost>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigWatchStatus {
    pub enabled: bool,
    pub config_path: String,
    pub watching_files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigUpdatedEvent {
    pub config_path: String,
    pub hosts: Vec<SshConfigHost>,
    pub included_files: Vec<String>,
    pub updated_at: u64,
}

#[derive(Debug, Clone)]
enum MatchCriterion {
    All,
    Host { negated: bool, patterns: Vec<String> },
    OriginalHost { negated: bool, patterns: Vec<String> },
    User { negated: bool, patterns: Vec<String> },
    LocalUser { negated: bool, patterns: Vec<String> },
    Canonical,
    Final,
    Unsupported,
}

#[derive(Debug, Clone)]
enum BlockCondition {
    Global,
    Host(Vec<String>),
    Match(Vec<MatchCriterion>),
}

#[derive(Debug, Clone, Default)]
struct SshBlockOptions {
    hostname: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    connect_timeout: Option<u64>,
    identity_file: Option<String>,
    forward_agent: Option<bool>,
    forward_x11: Option<bool>,
    forward_x11_trusted: Option<bool>,
    proxy_jump: Option<String>,
    proxy_command: Option<String>,
    remote_command: Option<String>, // Some("") represents explicit `RemoteCommand none`
}

#[derive(Debug, Clone)]
struct SshConfigBlock {
    condition: BlockCondition,
    options: SshBlockOptions,
    source_file: String,
}

pub fn user_home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return PathBuf::from(profile);
            }
        }
        if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
            let combined = format!("{}{}", drive, path);
            if !combined.trim().is_empty() {
                return PathBuf::from(combined);
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    std::env::temp_dir()
}

pub fn default_ssh_config_path_buf() -> PathBuf {
    user_home_dir().join(".ssh").join("config")
}

pub fn current_os_username() -> String {
    #[cfg(target_os = "windows")]
    {
        std::env::var("USERNAME")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "user".to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("USER")
            .or_else(|_| std::env::var("LOGNAME"))
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "user".to_string())
    }
}

pub fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return normalize_display_path(&user_home_dir());
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        return normalize_display_path(&user_home_dir().join(rest));
    }
    trimmed.to_string()
}

fn normalize_display_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub fn parse_ssh_config_from_path(path: &Path) -> Result<SshConfigParseResult, String> {
    let display_path = normalize_display_path(path);
    if !path.exists() {
        return Ok(SshConfigParseResult {
            config_path: display_path,
            exists: false,
            included_files: Vec::new(),
            hosts: Vec::new(),
            warnings: Vec::new(),
        });
    }

    // If the user enters a directory (e.g. ~/.ssh or ~/.ssh/config.d), resolve dir/config
    // when present, or scan regular config files inside that folder.
    let target_files: Vec<PathBuf> = if path.is_dir() {
        let direct_config = path.join("config");
        if direct_config.is_file() {
            vec![direct_config]
        } else {
            let mut entries: Vec<PathBuf> = fs::read_dir(path)
                .map_err(|e| {
                    format!(
                        "Failed to read SSH config directory '{}': {}",
                        display_path, e
                    )
                })?
                .filter_map(|e| e.ok().map(|ent| ent.path()))
                .filter(|p| {
                    if !p.is_file() {
                        return false;
                    }
                    let fname = p
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.to_ascii_lowercase())
                        .unwrap_or_default();
                    let ext = p
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|s| s.to_ascii_lowercase())
                        .unwrap_or_default();
                    // Skip SSH keys, known_hosts, authorized_keys, and backup files
                    if matches!(
                        ext.as_str(),
                        "pub" | "pem" | "key" | "ppk" | "bak" | "old" | "log"
                    ) || fname.starts_with("id_")
                        || fname.starts_with("known_hosts")
                        || fname.starts_with("authorized_keys")
                    {
                        return false;
                    }
                    true
                })
                .collect();
            entries.sort();
            entries
        }
    } else {
        vec![path.to_path_buf()]
    };

    if target_files.is_empty() {
        return Ok(SshConfigParseResult {
            config_path: display_path,
            exists: true,
            included_files: Vec::new(),
            hosts: Vec::new(),
            warnings: vec![format!(
                "No SSH config files found inside directory '{}'",
                normalize_display_path(path)
            )],
        });
    }

    let mut blocks = vec![SshConfigBlock {
        condition: BlockCondition::Global,
        options: SshBlockOptions::default(),
        source_file: display_path.clone(),
    }];
    let mut active_files = HashSet::new();
    let mut included_files = Vec::new();
    let mut warnings = Vec::new();
    let mut current_block = 0usize;

    for target_file in &target_files {
        parse_file_into(
            target_file,
            &mut active_files,
            &mut included_files,
            &mut warnings,
            &mut blocks,
            &mut current_block,
        )?;
    }

    let local_user = current_os_username();
    let mut hosts = Vec::new();
    let mut seen_aliases = HashSet::new();

    for block in &blocks {
        let BlockCondition::Host(patterns) = &block.condition else {
            continue;
        };
        for pattern in patterns {
            if pattern.starts_with('!') || pattern_has_wildcard(pattern) {
                continue;
            }
            if !seen_aliases.insert(pattern.to_ascii_lowercase()) {
                continue;
            }
            match resolve_host_alias(pattern, &blocks, &local_user, &block.source_file) {
                Ok(host) => hosts.push(host),
                Err(err) => warnings.push(format!("Host '{}': {}", pattern, err)),
            }
        }
    }

    Ok(SshConfigParseResult {
        config_path: display_path,
        exists: true,
        included_files,
        hosts,
        warnings,
    })
}

fn parse_file_into(
    path: &Path,
    active_files: &mut HashSet<PathBuf>,
    included_files: &mut Vec<String>,
    warnings: &mut Vec<String>,
    blocks: &mut Vec<SshConfigBlock>,
    current_block: &mut usize,
) -> Result<(), String> {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    if !active_files.insert(canonical.clone()) {
        warnings.push(format!(
            "Skipped recursive SSH config Include: {}",
            normalize_display_path(&canonical)
        ));
        return Ok(());
    }

    let content = fs::read_to_string(&canonical).map_err(|e| {
        format!(
            "Failed to read SSH config '{}': {}",
            normalize_display_path(&canonical),
            e
        )
    })?;
    let source_label = normalize_display_path(&canonical);
    if !included_files.contains(&source_label) {
        included_files.push(source_label.clone());
    }
    let base_dir = canonical
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| default_ssh_config_path_buf().parent().unwrap_or(Path::new(".")).to_path_buf());

    for raw_line in content.lines() {
        // Handle RemoteCommand before general tokenization so quotes and shell arguments remain intact.
        if let Some(rc_val) = extract_raw_directive(raw_line, "remotecommand") {
            if blocks[*current_block].options.remote_command.is_none() {
                if rc_val.eq_ignore_ascii_case("none") {
                    blocks[*current_block].options.remote_command = Some(String::new());
                } else {
                    blocks[*current_block].options.remote_command = Some(rc_val);
                }
            }
            continue;
        }
        if let Some(pc_val) = extract_raw_directive(raw_line, "proxycommand") {
            let opts = &mut blocks[*current_block].options;
            if opts.proxy_jump.is_none() && opts.proxy_command.is_none() {
                if pc_val.eq_ignore_ascii_case("none") {
                    opts.proxy_command = Some(String::new());
                } else {
                    opts.proxy_command = Some(pc_val);
                }
            }
            continue;
        }

        let cleaned = strip_ssh_comment(raw_line).trim();
        if cleaned.is_empty() {
            continue;
        }
        let tokens = split_ssh_tokens(cleaned);
        if tokens.is_empty() {
            continue;
        }

        let (key_raw, values) = split_keyword_and_values(&tokens);
        let key = key_raw.to_ascii_lowercase();

        if key == "include" {
            for pat in &values {
                for inc_path in expand_include_paths(&base_dir, pat) {
                    if inc_path.is_file() {
                        parse_file_into(
                            &inc_path,
                            active_files,
                            included_files,
                            warnings,
                            blocks,
                            current_block,
                        )?;
                    }
                }
            }
            continue;
        }

        if key == "host" {
            blocks.push(SshConfigBlock {
                condition: BlockCondition::Host(values),
                options: SshBlockOptions::default(),
                source_file: source_label.clone(),
            });
            *current_block = blocks.len() - 1;
            continue;
        }

        if key == "match" {
            let criteria = parse_match_criteria(&values);
            blocks.push(SshConfigBlock {
                condition: BlockCondition::Match(criteria),
                options: SshBlockOptions::default(),
                source_file: source_label.clone(),
            });
            *current_block = blocks.len() - 1;
            continue;
        }

        apply_directive(&mut blocks[*current_block].options, &key, &values);
    }

    active_files.remove(&canonical);
    Ok(())
}

fn extract_raw_directive(raw_line: &str, directive_lower: &str) -> Option<String> {
    let trimmed = raw_line.trim_start();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let split_idx = trimmed
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(trimmed.len());
    let kw = &trimmed[..split_idx];
    if !kw.eq_ignore_ascii_case(directive_lower) {
        return None;
    }
    let rest = trimmed[split_idx..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim();
    if rest.is_empty() {
        return None;
    }
    // Strip trailing comment only if outside quotes
    let val = strip_ssh_comment(rest).trim();
    if val.is_empty() {
        return None;
    }
    // Unwrap matching outer quotes if the entire value is quoted
    if val.len() >= 2
        && ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
    {
        Some(val[1..val.len() - 1].to_string())
    } else {
        Some(val.to_string())
    }
}

fn strip_ssh_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' && in_double {
            escaped = true;
            continue;
        }
        match ch {
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            '#' if !in_double && !in_single => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn split_ssh_tokens(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_double = false;
    let mut in_single = false;
    let mut chars = line.chars().peekable();

    while let Some(ch) = chars.next() {
        match ch {
            '"' if !in_single => {
                in_double = !in_double;
            }
            '\'' if !in_double => {
                in_single = !in_single;
            }
            '\\' if in_double => {
                if let Some(&next) = chars.peek() {
                    if next == '"' || next == '\\' {
                        if let Some(escaped) = chars.next() {
                            current.push(escaped);
                        }
                    } else {
                        current.push(ch);
                    }
                } else {
                    current.push(ch);
                }
            }
            c if c.is_whitespace() && !in_double && !in_single => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn split_keyword_and_values(tokens: &[String]) -> (String, Vec<String>) {
    let first = &tokens[0];
    if let Some((k, v)) = first.split_once('=') {
        let mut vals = Vec::new();
        if !v.is_empty() {
            vals.push(v.to_string());
        }
        vals.extend(tokens[1..].iter().cloned());
        return (k.to_string(), vals);
    }
    if tokens.len() >= 2 && tokens[1] == "=" {
        return (first.clone(), tokens[2..].to_vec());
    }
    if tokens.len() >= 2 {
        if let Some(rest) = tokens[1].strip_prefix('=') {
            let mut vals = Vec::new();
            if !rest.is_empty() {
                vals.push(rest.to_string());
            }
            vals.extend(tokens[2..].iter().cloned());
            return (first.clone(), vals);
        }
    }
    (first.clone(), tokens[1..].to_vec())
}

fn parse_match_criteria(tokens: &[String]) -> Vec<MatchCriterion> {
    let mut criteria = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let raw = tokens[i].as_str();
        let (negated, key_part) = raw
            .strip_prefix('!')
            .map(|s| (true, s))
            .unwrap_or((false, raw));

        // Support `key=val` syntax inside Match directives
        let (kw, inline_val) = match key_part.split_once('=') {
            Some((k, v)) => (k.to_ascii_lowercase(), Some(v.to_string())),
            None => (key_part.to_ascii_lowercase(), None),
        };

        let next_arg = |idx: &mut usize| -> Option<String> {
            if let Some(v) = inline_val.clone() {
                return Some(v);
            }
            if *idx + 1 < tokens.len() {
                *idx += 1;
                Some(tokens[*idx].clone())
            } else {
                None
            }
        };

        match kw.as_str() {
            "all" => criteria.push(MatchCriterion::All),
            "canonical" => criteria.push(MatchCriterion::Canonical),
            "final" => criteria.push(MatchCriterion::Final),
            "host" => {
                if let Some(arg) = next_arg(&mut i) {
                    let patterns = arg
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    criteria.push(MatchCriterion::Host { negated, patterns });
                } else {
                    criteria.push(MatchCriterion::Unsupported);
                }
            }
            "originalhost" => {
                if let Some(arg) = next_arg(&mut i) {
                    let patterns = arg
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    criteria.push(MatchCriterion::OriginalHost { negated, patterns });
                } else {
                    criteria.push(MatchCriterion::Unsupported);
                }
            }
            "user" => {
                if let Some(arg) = next_arg(&mut i) {
                    let patterns = arg
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    criteria.push(MatchCriterion::User { negated, patterns });
                } else {
                    criteria.push(MatchCriterion::Unsupported);
                }
            }
            "localuser" => {
                if let Some(arg) = next_arg(&mut i) {
                    let patterns = arg
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    criteria.push(MatchCriterion::LocalUser { negated, patterns });
                } else {
                    criteria.push(MatchCriterion::Unsupported);
                }
            }
            "exec" | "tagged" | "localnetwork" => {
                // Consume the predicate argument and mark unsupported so runtime predicates never leak
                let _ = next_arg(&mut i);
                criteria.push(MatchCriterion::Unsupported);
            }
            _ => {
                criteria.push(MatchCriterion::Unsupported);
            }
        }
        i += 1;
    }
    if criteria.is_empty() {
        criteria.push(MatchCriterion::Unsupported);
    }
    criteria
}

fn apply_directive(opts: &mut SshBlockOptions, key: &str, values: &[String]) {
    let Some(first) = values.first() else {
        return;
    };
    match key {
        "hostname" if opts.hostname.is_none() => opts.hostname = Some(first.clone()),
        "user" if opts.user.is_none() => opts.user = Some(first.clone()),
        "port" if opts.port.is_none() => {
            if let Ok(p) = first.parse::<u16>() {
                if p > 0 {
                    opts.port = Some(p);
                }
            }
        }
        "connecttimeout" if opts.connect_timeout.is_none() => {
            if let Ok(t) = first.parse::<u64>() {
                if t > 0 {
                    opts.connect_timeout = Some(t);
                }
            }
        }
        "identityfile" if opts.identity_file.is_none() => {
            opts.identity_file = Some(first.clone());
        }
        "forwardagent" if opts.forward_agent.is_none() => {
            opts.forward_agent = parse_yes_no_opt(first);
        }
        "forwardx11" if opts.forward_x11.is_none() => {
            opts.forward_x11 = parse_yes_no_opt(first);
        }
        "forwardx11trusted" if opts.forward_x11_trusted.is_none() => {
            opts.forward_x11_trusted = parse_yes_no_opt(first);
        }
        "proxyjump" if opts.proxy_jump.is_none() && opts.proxy_command.is_none() => {
            opts.proxy_jump = Some(values.join(","));
        }
        _ => {}
    }
}

fn parse_yes_no_opt(val: &str) -> Option<bool> {
    if val.eq_ignore_ascii_case("yes") || val.eq_ignore_ascii_case("true") {
        Some(true)
    } else if val.eq_ignore_ascii_case("no") || val.eq_ignore_ascii_case("false") {
        Some(false)
    } else {
        None
    }
}

fn merge_first_options(dst: &mut SshBlockOptions, src: &SshBlockOptions) {
    if dst.hostname.is_none() {
        dst.hostname = src.hostname.clone();
    }
    if dst.user.is_none() {
        dst.user = src.user.clone();
    }
    if dst.port.is_none() {
        dst.port = src.port;
    }
    if dst.connect_timeout.is_none() {
        dst.connect_timeout = src.connect_timeout;
    }
    if dst.identity_file.is_none() {
        dst.identity_file = src.identity_file.clone();
    }
    if dst.forward_agent.is_none() {
        dst.forward_agent = src.forward_agent;
    }
    if dst.forward_x11.is_none() {
        dst.forward_x11 = src.forward_x11;
    }
    if dst.forward_x11_trusted.is_none() {
        dst.forward_x11_trusted = src.forward_x11_trusted;
    }
    if dst.proxy_jump.is_none() && dst.proxy_command.is_none() {
        dst.proxy_jump = src.proxy_jump.clone();
        dst.proxy_command = src.proxy_command.clone();
    }
    if dst.remote_command.is_none() {
        dst.remote_command = src.remote_command.clone();
    }
}

fn resolve_options_for_alias(
    alias: &str,
    blocks: &[SshConfigBlock],
    local_user: &str,
) -> (SshBlockOptions, bool) {
    let mut resolved = SshBlockOptions::default();
    let mut matched_by_match_block = false;

    for block in blocks {
        let matched = match &block.condition {
            BlockCondition::Global => true,
            BlockCondition::Host(patterns) => host_patterns_match(patterns, alias),
            BlockCondition::Match(criteria) => {
                let effective_host = resolved.hostname.as_deref().unwrap_or(alias);
                let effective_user = resolved.user.as_deref().unwrap_or(local_user);
                let is_match = evaluate_match_criteria(
                    criteria,
                    alias,
                    effective_host,
                    effective_user,
                    local_user,
                );
                if is_match {
                    matched_by_match_block = true;
                }
                is_match
            }
        };
        if matched {
            merge_first_options(&mut resolved, &block.options);
        }
    }
    (resolved, matched_by_match_block)
}

fn evaluate_match_criteria(
    criteria: &[MatchCriterion],
    original_host: &str,
    resolved_host: &str,
    effective_user: &str,
    local_user: &str,
) -> bool {
    for criterion in criteria {
        let ok = match criterion {
            MatchCriterion::All | MatchCriterion::Canonical | MatchCriterion::Final => true,
            MatchCriterion::Host { negated, patterns } => {
                let m = host_patterns_match(patterns, resolved_host)
                    || host_patterns_match(patterns, original_host);
                if *negated { !m } else { m }
            }
            MatchCriterion::OriginalHost { negated, patterns } => {
                let m = host_patterns_match(patterns, original_host);
                if *negated { !m } else { m }
            }
            MatchCriterion::User { negated, patterns } => {
                let m = host_patterns_match(patterns, effective_user);
                if *negated { !m } else { m }
            }
            MatchCriterion::LocalUser { negated, patterns } => {
                let m = host_patterns_match(patterns, local_user);
                if *negated { !m } else { m }
            }
            MatchCriterion::Unsupported => false,
        };
        if !ok {
            return false;
        }
    }
    true
}

fn resolve_host_alias(
    alias: &str,
    blocks: &[SshConfigBlock],
    local_user: &str,
    source_file: &str,
) -> Result<SshConfigHost, String> {
    let (opts, matched_by_match_block) = resolve_options_for_alias(alias, blocks, local_user);

    let hostname = opts
        .hostname
        .as_deref()
        .map(|h| expand_tokens(h, alias, alias, opts.user.as_deref(), opts.port, None))
        .unwrap_or_else(|| alias.to_string());
    let port = opts.port.unwrap_or(22);
    let identity_file = opts.identity_file.as_deref().map(|k| {
        expand_tilde_path(&expand_tokens(
            k,
            alias,
            &hostname,
            opts.user.as_deref(),
            Some(port),
            None,
        ))
    });

    let mut proxy_chain = Vec::new();
    let mut active_aliases = HashSet::from([alias.to_ascii_lowercase()]);
    let mut emitted_aliases = HashSet::new();
    append_proxy_jump_chain(
        alias,
        &opts,
        blocks,
        local_user,
        &mut active_aliases,
        &mut emitted_aliases,
        &mut proxy_chain,
        0,
    )?;

    let jump_host = if proxy_chain.is_empty() {
        None
    } else {
        Some(
            proxy_chain
                .iter()
                .map(format_proxy_hop)
                .collect::<Vec<_>>()
                .join(","),
        )
    };

    let proxy_command = opts
        .proxy_command
        .as_deref()
        .filter(|c| !c.trim().is_empty())
        .map(|c| {
            expand_tokens(
                c,
                alias,
                &hostname,
                opts.user.as_deref(),
                Some(port),
                jump_host.as_deref(),
            )
        });

    let remote_command_defined = opts.remote_command.is_some();
    let remote_command = opts
        .remote_command
        .as_deref()
        .filter(|c| !c.trim().is_empty())
        .map(|c| {
            expand_tokens(
                c,
                alias,
                &hostname,
                opts.user.as_deref(),
                Some(port),
                jump_host.as_deref(),
            )
        });

    let forward_x11 = opts.forward_x11.unwrap_or(false) || opts.forward_x11_trusted.unwrap_or(false);
    let forward_agent = opts.forward_agent.unwrap_or(false);

    Ok(SshConfigHost {
        alias: alias.to_string(),
        hostname,
        user: opts.user,
        port,
        identity_file,
        forward_x11,
        forward_agent,
        connect_timeout: opts.connect_timeout,
        proxy_chain,
        jump_host,
        proxy_command,
        remote_command,
        remote_command_defined,
        matched_by_match_block,
        source_file: source_file.to_string(),
    })
}

fn format_proxy_hop(hop: &SshConfigProxyHop) -> String {
    let host_part = if hop.host.contains(':') && !hop.host.starts_with('[') {
        format!("[{}]", hop.host)
    } else {
        hop.host.clone()
    };
    let with_user = match hop.user.as_deref().filter(|u| !u.is_empty()) {
        Some(u) => format!("{}@{}", u, host_part),
        None => host_part,
    };
    match hop.port.filter(|&p| p != 22) {
        Some(p) => format!("{}:{}", with_user, p),
        None => with_user,
    }
}

#[derive(Debug, Clone)]
struct ProxyJumpTarget {
    host: String,
    user: Option<String>,
    port: Option<u16>,
}

fn parse_proxy_jump_target(raw: &str) -> Result<ProxyJumpTarget, String> {
    let (user, host_port) = raw
        .rsplit_once('@')
        .map(|(u, h)| (Some(u.to_string()), h))
        .unwrap_or((None, raw));
    if host_port.is_empty() {
        return Err(format!("Empty ProxyJump target '{}'", raw));
    }
    let (host, port) = if let Some(bracketed) = host_port.strip_prefix('[') {
        let (h, suffix) = bracketed
            .split_once(']')
            .ok_or_else(|| format!("Invalid bracketed ProxyJump host '{}'", raw))?;
        let p = suffix
            .strip_prefix(':')
            .filter(|s| !s.is_empty())
            .map(|s| {
                s.parse::<u16>()
                    .map_err(|_| format!("Invalid ProxyJump port in '{}'", raw))
            })
            .transpose()?;
        (h.to_string(), p)
    } else if host_port.matches(':').count() == 1 {
        let (h, p_str) = host_port.rsplit_once(':').unwrap_or((host_port, ""));
        let p = if p_str.is_empty() {
            None
        } else {
            Some(
                p_str
                    .parse::<u16>()
                    .map_err(|_| format!("Invalid ProxyJump port in '{}'", raw))?,
            )
        };
        (h.to_string(), p)
    } else {
        (host_port.to_string(), None)
    };
    if host.is_empty() {
        return Err(format!("Empty ProxyJump host in '{}'", raw));
    }
    Ok(ProxyJumpTarget { host, user, port })
}

#[allow(clippy::too_many_arguments)]
fn append_proxy_jump_chain(
    alias: &str,
    options: &SshBlockOptions,
    blocks: &[SshConfigBlock],
    local_user: &str,
    active_aliases: &mut HashSet<String>,
    emitted_aliases: &mut HashSet<String>,
    proxy_chain: &mut Vec<SshConfigProxyHop>,
    depth: usize,
) -> Result<(), String> {
    let Some(proxy_jump) = options
        .proxy_jump
        .as_deref()
        .filter(|v| !v.trim().is_empty() && !v.trim().eq_ignore_ascii_case("none"))
    else {
        return Ok(());
    };
    if depth >= MAX_PROXY_JUMP_DEPTH {
        return Err(format!("ProxyJump chain exceeds {} hops", MAX_PROXY_JUMP_DEPTH));
    }

    for hop_raw in proxy_jump.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let expanded = expand_tokens(hop_raw, alias, alias, options.user.as_deref(), options.port, None);
        let target = parse_proxy_jump_target(&expanded)?;
        let target_key = target.host.to_ascii_lowercase();
        if !active_aliases.insert(target_key.clone()) {
            return Err(format!("Recursive ProxyJump loop detected at '{}'", target.host));
        }

        let (jump_opts, _) = resolve_options_for_alias(&target.host, blocks, local_user);
        append_proxy_jump_chain(
            &target.host,
            &jump_opts,
            blocks,
            local_user,
            active_aliases,
            emitted_aliases,
            proxy_chain,
            depth + 1,
        )?;
        active_aliases.remove(&target_key);

        if !emitted_aliases.insert(target_key) {
            continue;
        }
        let resolved_host = jump_opts
            .hostname
            .as_deref()
            .map(|h| {
                expand_tokens(
                    h,
                    &target.host,
                    &target.host,
                    jump_opts.user.as_deref(),
                    jump_opts.port,
                    None,
                )
            })
            .unwrap_or_else(|| target.host.clone());
        let resolved_user = target.user.or(jump_opts.user);
        let resolved_port = target.port.or(jump_opts.port);
        let resolved_key = jump_opts.identity_file.as_deref().map(|k| {
            expand_tilde_path(&expand_tokens(
                k,
                &target.host,
                &resolved_host,
                resolved_user.as_deref(),
                resolved_port,
                None,
            ))
        });

        proxy_chain.push(SshConfigProxyHop {
            alias: target.host,
            host: resolved_host,
            user: resolved_user,
            port: resolved_port,
            identity_file: resolved_key,
        });
    }
    Ok(())
}

fn expand_tokens(
    value: &str,
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    port: Option<u16>,
    proxy_jump: Option<&str>,
) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('%') => out.push('%'),
            Some('h') => out.push_str(hostname),
            Some('n') => out.push_str(alias),
            Some('r') => out.push_str(user.unwrap_or_default()),
            Some('p') => out.push_str(&port.unwrap_or(22).to_string()),
            Some('j') => out.push_str(proxy_jump.unwrap_or_default()),
            Some(other) => {
                out.push('%');
                out.push(other);
            }
            None => out.push('%'),
        }
    }
    out
}

fn pattern_has_wildcard(pattern: &str) -> bool {
    pattern.contains('*') || pattern.contains('?')
}

fn host_patterns_match(patterns: &[String], value: &str) -> bool {
    let mut matched = false;
    for raw in patterns {
        let (negated, pat) = raw
            .strip_prefix('!')
            .map(|p| (true, p))
            .unwrap_or((false, raw.as_str()));
        if wildcard_match(pat, value) {
            if negated {
                return false;
            }
            matched = true;
        }
    }
    matched
}

fn wildcard_match(pattern: &str, value: &str) -> bool {
    let p = pattern.to_ascii_lowercase().into_bytes();
    let v = value.to_ascii_lowercase().into_bytes();
    let (mut pi, mut vi) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut star_match_vi = 0usize;

    while vi < v.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == v[vi]) {
            pi += 1;
            vi += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_idx = Some(pi);
            pi += 1;
            star_match_vi = vi;
        } else if let Some(s) = star_idx {
            pi = s + 1;
            star_match_vi += 1;
            vi = star_match_vi;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

fn expand_include_paths(base_dir: &Path, pattern: &str) -> Vec<PathBuf> {
    let expanded = expand_tilde_path(pattern);
    let pat_path = PathBuf::from(&expanded);
    let full = if pat_path.is_absolute() {
        pat_path
    } else {
        base_dir.join(pat_path)
    };

    let full_str = full.to_string_lossy().to_string();
    if !full_str.contains('*') && !full_str.contains('?') {
        return if full.exists() { vec![full] } else { Vec::new() };
    }

    let Some(parent) = full.parent() else {
        return Vec::new();
    };
    let Some(file_pat) = full.file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };

    let mut matched = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            if wildcard_match(file_pat, name) {
                matched.push(p);
            }
        }
    }
    matched.sort();
    matched
}

// ==================== Live Watcher Service ====================

struct WatcherInner {
    enabled: bool,
    config_path: PathBuf,
    watching_files: usize,
    stop_flag: Arc<std::sync::atomic::AtomicBool>,
}

pub struct SshConfigWatcherState {
    inner: Arc<Mutex<WatcherInner>>,
}

impl Default for SshConfigWatcherState {
    fn default() -> Self {
        Self::new()
    }
}

impl SshConfigWatcherState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(WatcherInner {
                enabled: false,
                config_path: default_ssh_config_path_buf(),
                watching_files: 0,
                stop_flag: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            })),
        }
    }
}

fn compute_files_fingerprint(root: &Path) -> (Option<String>, usize) {
    if !root.exists() {
        return (None, 0);
    }
    let parsed = match parse_ssh_config_from_path(root) {
        Ok(p) => p,
        Err(_) => return (None, 0),
    };
    let mut hasher = Sha256::new();
    let count = parsed.included_files.len();
    for file in &parsed.included_files {
        hasher.update(file.as_bytes());
        hasher.update([0]);
        if let Ok(meta) = fs::metadata(file) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            hasher.update(mtime.to_le_bytes());
            hasher.update(meta.len().to_le_bytes());
        }
        if let Ok(bytes) = fs::read(file) {
            hasher.update(&bytes);
        }
    }
    let digest = format!("{:x}", hasher.finalize());
    (Some(digest), count)
}

#[tauri::command]
pub fn get_default_ssh_config_path() -> String {
    normalize_display_path(&default_ssh_config_path_buf())
}

#[tauri::command]
pub fn parse_ssh_config_hosts(custom_path: Option<String>) -> Result<SshConfigParseResult, String> {
    let path = custom_path
        .map(|s| s.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
        .filter(|s| !s.is_empty())
        .map(|s| crate::session_import::resolve_user_input_path(&s))
        .unwrap_or_else(default_ssh_config_path_buf);
    parse_ssh_config_from_path(&path)
}

#[tauri::command]
pub fn get_ssh_config_watch_status(state: State<'_, SshConfigWatcherState>) -> SshConfigWatchStatus {
    let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    SshConfigWatchStatus {
        enabled: guard.enabled,
        config_path: normalize_display_path(&guard.config_path),
        watching_files: guard.watching_files,
    }
}

#[tauri::command]
pub fn set_ssh_config_watch(
    app: AppHandle,
    state: State<'_, SshConfigWatcherState>,
    enabled: bool,
    custom_path: Option<String>,
) -> Result<SshConfigWatchStatus, String> {
    let target_path = custom_path
        .map(|s| s.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
        .filter(|s| !s.is_empty())
        .map(|s| crate::session_import::resolve_user_input_path(&s))
        .unwrap_or_else(default_ssh_config_path_buf);

    let new_stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(!enabled));
    let state_arc = Arc::clone(&state.inner);

    {
        let mut guard = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        // Signal any existing watcher thread to stop
        guard
            .stop_flag
            .store(true, std::sync::atomic::Ordering::SeqCst);
        guard.enabled = enabled;
        guard.config_path = target_path.clone();
        guard.stop_flag = Arc::clone(&new_stop_flag);
    }

    let (initial_fp, file_count) = compute_files_fingerprint(&target_path);
    {
        let mut guard = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        guard.watching_files = if enabled { file_count } else { 0 };
    }

    if enabled {
        let watch_path = target_path.clone();
        let watch_state = Arc::clone(&state_arc);
        std::thread::Builder::new()
            .name("aiterminal-ssh-config-watcher".to_string())
            .spawn(move || {
                let mut last_fp = initial_fp;
                while !new_stop_flag.load(std::sync::atomic::Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_secs(2));
                    if new_stop_flag.load(std::sync::atomic::Ordering::SeqCst) {
                        break;
                    }
                    let (current_fp, count) = compute_files_fingerprint(&watch_path);
                    if let Ok(mut guard) = watch_state.lock() {
                        guard.watching_files = count;
                    }
                    if current_fp != last_fp {
                        last_fp = current_fp;
                        if let Ok(parsed) = parse_ssh_config_from_path(&watch_path) {
                            let updated_at = std::time::SystemTime::now()
                                .duration_since(UNIX_EPOCH)
                                .map(|d| d.as_millis() as u64)
                                .unwrap_or(0);
                            let _ = app.emit(
                                "ssh-config-updated",
                                SshConfigUpdatedEvent {
                                    config_path: parsed.config_path,
                                    hosts: parsed.hosts,
                                    included_files: parsed.included_files,
                                    updated_at,
                                },
                            );
                        }
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn SSH config watcher: {}", e))?;
    }

    Ok(SshConfigWatchStatus {
        enabled,
        config_path: normalize_display_path(&target_path),
        watching_files: if enabled { file_count } else { 0 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_match_blocks_proxyjump_chains_and_remote_command() {
        let dir = std::env::temp_dir().join(format!("aiterm-ssh-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = dir.join("config");
        fs::write(
            &cfg,
            r#"
Host bastion
    HostName 10.0.0.1
    User jumpuser
    Port 2200

Host midhop
    HostName 10.0.1.1
    User miduser
    ProxyJump bastion

Host app-prod
    HostName 10.0.2.50
    Port 2222
    ProxyJump midhop
    RemoteCommand tmux new-session -A -s %n

Match host 10.0.2.*
    User prod-ops
    ForwardX11 yes

Match exec "false"
    User wrong-user
    Port 9999

Host *
    User fallback-user
    ConnectTimeout 15
"#,
        )
        .unwrap();

        let result = parse_ssh_config_from_path(&cfg).unwrap();
        let prod = result
            .hosts
            .iter()
            .find(|h| h.alias == "app-prod")
            .expect("app-prod should exist");

        assert_eq!(prod.hostname, "10.0.2.50");
        assert_eq!(prod.port, 2222);
        assert_eq!(prod.user.as_deref(), Some("prod-ops"));
        assert!(prod.forward_x11);
        assert!(prod.matched_by_match_block);
        assert_eq!(prod.connect_timeout, Some(15));
        assert_eq!(
            prod.remote_command.as_deref(),
            Some("tmux new-session -A -s app-prod")
        );
        assert!(prod.remote_command_defined);
        assert_eq!(prod.proxy_chain.len(), 2);
        assert_eq!(prod.proxy_chain[0].host, "10.0.0.1");
        assert_eq!(prod.proxy_chain[0].port, Some(2200));
        assert_eq!(prod.proxy_chain[1].host, "10.0.1.1");
        assert_eq!(
            prod.jump_host.as_deref(),
            Some("jumpuser@10.0.0.1:2200,miduser@10.0.1.1")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_include_and_remote_command_none() {
        let dir = std::env::temp_dir().join(format!("aiterm-ssh-inc-{}", uuid::Uuid::new_v4()));
        let sub = dir.join("conf.d");
        fs::create_dir_all(&sub).unwrap();
        fs::write(
            sub.join("dev.conf"),
            "Host devbox\n  HostName dev.local\n  User alice\n  RemoteCommand none\n",
        )
        .unwrap();
        let cfg = dir.join("config");
        fs::write(&cfg, "Include conf.d/*.conf\n").unwrap();

        let res = parse_ssh_config_from_path(&cfg).unwrap();
        assert_eq!(res.hosts.len(), 1);
        assert_eq!(res.hosts[0].alias, "devbox");
        assert_eq!(res.hosts[0].hostname, "dev.local");
        assert_eq!(res.hosts[0].remote_command, None);
        assert!(res.hosts[0].remote_command_defined);

        let _ = fs::remove_dir_all(&dir);
    }
}
