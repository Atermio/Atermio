use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalGitStatus {
    pub repo_name: String,
    pub repo_slug: Option<String>,
    pub provider: Option<String>,
    pub branch: String,
    pub dirty: bool,
    pub staged: usize,
    pub modified: usize,
    pub untracked: usize,
    pub ahead: usize,
    pub behind: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct GitRepoPaths {
    work_root: PathBuf,
    git_dir: PathBuf,
    common_dir: PathBuf,
}

fn expand_home_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    #[cfg(target_os = "windows")]
    let home = std::env::var("USERPROFILE").ok().map(PathBuf::from);
    #[cfg(not(target_os = "windows"))]
    let home = std::env::var("HOME").ok().map(PathBuf::from);

    if trimmed.is_empty() || trimmed == "~" {
        return home.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(base) = home {
            return base.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Walks parent directories starting at `start` to locate a `.git` directory or
/// worktree/submodule `.git` pointer file without spawning any external process.
fn find_git_repo(start: &Path) -> Option<GitRepoPaths> {
    let mut cur = if start.is_file() {
        start.parent()?.to_path_buf()
    } else {
        start.to_path_buf()
    };

    for _ in 0..64 {
        let dot_git = cur.join(".git");
        if dot_git.is_dir() {
            return Some(GitRepoPaths {
                work_root: cur,
                git_dir: dot_git.clone(),
                common_dir: dot_git,
            });
        }
        if dot_git.is_file() {
            if let Ok(content) = std::fs::read_to_string(&dot_git) {
                for line in content.lines() {
                    if let Some(raw_dir) = line.trim().strip_prefix("gitdir:") {
                        let rel = PathBuf::from(raw_dir.trim());
                        let git_dir = if rel.is_absolute() {
                            rel
                        } else {
                            cur.join(rel)
                        };
                        let common_dir = resolve_common_dir(&git_dir);
                        return Some(GitRepoPaths {
                            work_root: cur,
                            git_dir,
                            common_dir,
                        });
                    }
                }
            }
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn resolve_common_dir(git_dir: &Path) -> PathBuf {
    let commondir_file = git_dir.join("commondir");
    if let Ok(raw) = std::fs::read_to_string(commondir_file) {
        let rel = raw.trim();
        if !rel.is_empty() {
            let candidate = PathBuf::from(rel);
            return if candidate.is_absolute() {
                candidate
            } else {
                git_dir.join(candidate)
            };
        }
    }
    git_dir.to_path_buf()
}

/// Reads `.git/HEAD` directly to produce a branch name or detached short SHA.
fn read_head_branch(git_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = raw.trim();
    if let Some(ref_path) = trimmed.strip_prefix("ref:") {
        let ref_name = ref_path.trim();
        let short = ref_name
            .strip_prefix("refs/heads/")
            .or_else(|| ref_name.strip_prefix("refs/tags/"))
            .unwrap_or(ref_name);
        if !short.is_empty() {
            return Some(short.to_string());
        }
    }
    if trimmed.len() >= 7 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!("@{}", &trimmed[..7]));
    }
    None
}

/// Extracts the `[remote "origin"]` URL (falling back to the first remote URL) from `.git/config`.
fn read_primary_remote_url(common_dir: &Path) -> Option<String> {
    let content = std::fs::read_to_string(common_dir.join("config")).ok()?;
    parse_primary_remote_url(&content)
}

pub(crate) fn parse_primary_remote_url(config_content: &str) -> Option<String> {
    let mut current_remote: Option<String> = None;
    let mut origin_url: Option<String> = None;
    let mut first_url: Option<String> = None;

    for raw_line in config_content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let inner = &line[1..line.len() - 1].trim();
            if let Some(rest) = inner.strip_prefix("remote ") {
                let name = rest.trim().trim_matches('"').to_string();
                current_remote = Some(name);
            } else {
                current_remote = None;
            }
            continue;
        }
        if let Some(ref remote_name) = current_remote {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("url") {
                    let url = v.trim().to_string();
                    if !url.is_empty() {
                        if first_url.is_none() {
                            first_url = Some(url.clone());
                        }
                        if remote_name.eq_ignore_ascii_case("origin") {
                            origin_url = Some(url);
                            break;
                        }
                    }
                }
            }
        }
    }

    origin_url.or(first_url)
}

/// Parses standard HTTPS, SSH (`ssh://`), and SCP-style (`git@host:owner/repo.git`) Git URLs
/// into `(provider, owner/repo)`.
pub(crate) fn parse_remote_provider_and_slug(url: &str) -> (Option<String>, Option<String>) {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return (None, None);
    }

    let (host_raw, path_raw) = if let Some(after_scheme) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
        .or_else(|| trimmed.strip_prefix("git://"))
    {
        let without_auth = after_scheme
            .rsplit_once('@')
            .map(|(_, r)| r)
            .unwrap_or(after_scheme);
        match without_auth.split_once('/') {
            Some((h, p)) => (h, p),
            None => return (None, None),
        }
    } else if let Some((left, right)) = trimmed.split_once(':') {
        // SCP-like syntax: git@github.com:owner/repo.git (exclude Windows drive paths like C:\...)
        if left.len() <= 1 || right.starts_with('\\') {
            return (None, None);
        }
        let host = left.rsplit_once('@').map(|(_, h)| h).unwrap_or(left);
        (host, right)
    } else {
        return (None, None);
    };

    let host = host_raw
        .split_once(':')
        .map(|(h, _)| h)
        .unwrap_or(host_raw)
        .to_ascii_lowercase();

    let provider = if host == "github.com" || host.ends_with(".github.com") {
        Some("github".to_string())
    } else if host == "gitee.com" || host.ends_with(".gitee.com") {
        Some("gitee".to_string())
    } else if host == "gitlab.com" || host.contains("gitlab") {
        Some("gitlab".to_string())
    } else if host == "bitbucket.org" || host.contains("bitbucket") {
        Some("bitbucket".to_string())
    } else if !host.is_empty() {
        Some("git".to_string())
    } else {
        None
    };

    let clean_path = path_raw
        .trim_start_matches('/')
        .trim_end_matches('/')
        .trim_end_matches(".git");
    let segments: Vec<&str> = clean_path.split('/').filter(|s| !s.is_empty()).collect();
    let slug = if segments.len() >= 2 {
        Some(format!(
            "{}/{}",
            segments[segments.len() - 2],
            segments[segments.len() - 1]
        ))
    } else if segments.len() == 1 {
        Some(segments[0].to_string())
    } else {
        None
    };

    (provider, slug)
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ParsedPorcelainV2 {
    pub branch: Option<String>,
    pub oid_short: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub staged: usize,
    pub modified: usize,
    pub untracked: usize,
}

pub(crate) fn parse_porcelain_v2_status(output: &str) -> ParsedPorcelainV2 {
    let mut parsed = ParsedPorcelainV2::default();
    for line in output.lines() {
        if let Some(head) = line.strip_prefix("# branch.head ") {
            let h = head.trim();
            if !h.is_empty() && h != "(detached)" {
                parsed.branch = Some(h.to_string());
            }
        } else if let Some(oid) = line.strip_prefix("# branch.oid ") {
            let o = oid.trim();
            if o.len() >= 7 && o != "(initial)" && o.chars().all(|c| c.is_ascii_hexdigit()) {
                parsed.oid_short = Some(o[..7].to_string());
            }
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for tok in ab.split_whitespace() {
                if let Some(a) = tok.strip_prefix('+') {
                    parsed.ahead = a.parse::<usize>().unwrap_or(0);
                } else if let Some(b) = tok.strip_prefix('-') {
                    parsed.behind = b.parse::<usize>().unwrap_or(0);
                }
            }
        } else if line.starts_with("? ") {
            parsed.untracked += 1;
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            // Format: `1 XY ...` or `2 XY ...`
            if let Some(xy) = line.split_whitespace().nth(1) {
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.');
                let y = chars.next().unwrap_or('.');
                if x != '.' {
                    parsed.staged += 1;
                }
                if y != '.' {
                    parsed.modified += 1;
                }
            }
        } else if line.starts_with("u ") {
            // Unmerged conflict entry counts as modified
            parsed.modified += 1;
        }
    }
    parsed
}

fn run_git_porcelain_status(cwd: &Path) -> Option<ParsedPorcelainV2> {
    let mut cmd = Command::new("git");
    cmd.args([
        "--no-optional-locks",
        "-C",
        &cwd.to_string_lossy(),
        "status",
        "--porcelain=v2",
        "--branch",
    ]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Some(parse_porcelain_v2_status(&text))
}

pub(crate) fn inspect_local_git_status_sync(cwd_raw: &str) -> Option<LocalGitStatus> {
    let dir = expand_home_path(cwd_raw);
    if !dir.exists() {
        return None;
    }
    let repo = find_git_repo(&dir)?;

    let repo_name = repo
        .work_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "repo".to_string());

    let remote_url = read_primary_remote_url(&repo.common_dir);
    let (provider, repo_slug) = remote_url
        .as_deref()
        .map(parse_remote_provider_and_slug)
        .unwrap_or((None, None));

    let head_fallback = read_head_branch(&repo.git_dir);

    if let Some(parsed) = run_git_porcelain_status(&dir) {
        let branch = parsed
            .branch
            .or_else(|| parsed.oid_short.map(|s| format!("@{}", s)))
            .or(head_fallback)
            .unwrap_or_else(|| "HEAD".to_string());
        let dirty = parsed.staged > 0 || parsed.modified > 0 || parsed.untracked > 0;
        return Some(LocalGitStatus {
            repo_name,
            repo_slug,
            provider,
            branch,
            dirty,
            staged: parsed.staged,
            modified: parsed.modified,
            untracked: parsed.untracked,
            ahead: parsed.ahead,
            behind: parsed.behind,
        });
    }

    // Pure-Rust fallback if `git` binary is unavailable
    Some(LocalGitStatus {
        repo_name,
        repo_slug,
        provider,
        branch: head_fallback.unwrap_or_else(|| "HEAD".to_string()),
        dirty: false,
        staged: 0,
        modified: 0,
        untracked: 0,
        ahead: 0,
        behind: 0,
    })
}

#[tauri::command]
pub async fn get_local_git_status(cwd: String) -> Result<Option<LocalGitStatus>, String> {
    tokio::task::spawn_blocking(move || inspect_local_git_status_sync(&cwd))
        .await
        .map_err(|e| format!("Failed to inspect local git status: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_https_ssh_and_scp_remote_urls() {
        assert_eq!(
            parse_remote_provider_and_slug("https://github.com/octocat/hello-world.git"),
            (Some("github".to_string()), Some("octocat/hello-world".to_string()))
        );
        assert_eq!(
            parse_remote_provider_and_slug("git@github.com:org-team/aiterminal.git"),
            (Some("github".to_string()), Some("org-team/aiterminal".to_string()))
        );
        assert_eq!(
            parse_remote_provider_and_slug("https://gitee.com/xiaoxiaofengye/aiterminal.git"),
            (Some("gitee".to_string()), Some("xiaoxiaofengye/aiterminal".to_string()))
        );
        assert_eq!(
            parse_remote_provider_and_slug("ssh://git@gitlab.example.com:2222/group/sub/service.git"),
            (Some("gitlab".to_string()), Some("sub/service".to_string()))
        );
        assert_eq!(
            parse_remote_provider_and_slug(r"C:\repos\local-bare.git"),
            (None, None)
        );
    }

    #[test]
    fn parses_primary_origin_remote_from_git_config() {
        let cfg = r#"
[core]
    repositoryformatversion = 0
[remote "upstream"]
    url = https://github.com/other/repo.git
[remote "origin"]
    url = git@github.com:my-org/aiterminal.git
"#;
        assert_eq!(
            parse_primary_remote_url(cfg).as_deref(),
            Some("git@github.com:my-org/aiterminal.git")
        );
    }

    #[test]
    fn parses_porcelain_v2_branch_counts_and_detached_head() {
        let clean = "\
# branch.oid 0123456789abcdef0123456789abcdef01234567
# branch.head main
# branch.upstream origin/main
# branch.ab +3 -1
1 M. N... 100644 100644 100644 abc def src/main.rs
1 .M N... 100644 100644 100644 abc def src/lib.rs
1 MM N... 100644 100644 100644 abc def src/app.rs
? untracked.txt
";
        let p = parse_porcelain_v2_status(clean);
        assert_eq!(p.branch.as_deref(), Some("main"));
        assert_eq!(p.ahead, 3);
        assert_eq!(p.behind, 1);
        assert_eq!(p.staged, 2);
        assert_eq!(p.modified, 2);
        assert_eq!(p.untracked, 1);

        let detached = "\
# branch.oid deadbeef0123456789abcdef0123456789abcdef
# branch.head (detached)
";
        let d = parse_porcelain_v2_status(detached);
        assert_eq!(d.branch, None);
        assert_eq!(d.oid_short.as_deref(), Some("deadbee"));
    }

    #[test]
    fn walks_git_directory_and_returns_none_outside_repo() {
        let base = std::env::temp_dir().join(format!(
            "aiterminal_git_info_test_{}",
            uuid::Uuid::new_v4()
        ));
        let non_repo = base.join("plain");
        let repo_root = base.join("demo-repo");
        let nested = repo_root.join("src").join("sub");
        let dot_git = repo_root.join(".git");
        std::fs::create_dir_all(&non_repo).unwrap();
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&dot_git).unwrap();
        std::fs::write(dot_git.join("HEAD"), "ref: refs/heads/feature/prompt\n").unwrap();
        std::fs::write(
            dot_git.join("config"),
            "[remote \"origin\"]\n\turl = https://github.com/acme/demo-repo.git\n",
        )
        .unwrap();

        assert_eq!(find_git_repo(&non_repo), None);
        let found = find_git_repo(&nested).expect("should detect ancestor .git");
        assert_eq!(found.work_root, repo_root);
        assert_eq!(
            read_head_branch(&found.git_dir).as_deref(),
            Some("feature/prompt")
        );
        let url = read_primary_remote_url(&found.common_dir).unwrap();
        assert_eq!(
            parse_remote_provider_and_slug(&url),
            (Some("github".to_string()), Some("acme/demo-repo".to_string()))
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
