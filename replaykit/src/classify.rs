//! Quiet-point classifier and prompt learning (Phase 2, step 2).
//!
//! Input: a [`Snapshot`] taken at a quiet point (the transport clock decided "nothing arrived
//! for N ms"). Output: what the device is waiting for. No timers, no I/O, no regex crate.
//!
//! Rule order (first match wins):
//!
//! 1. alternate screen                         -> `FullScreen`
//! 2. empty cursor line                        -> `Unknown`
//! 3. pager (`---- More ----`, `--More--`)     -> `Pager`
//! 4. *known* prompt (learned / seeded host)   -> `Prompt` / `PromptWithInput`
//! 5. password, login, confirm, input-with-default, any-key (suffix rules)
//! 6. structurally prompt-shaped, not yet known-> `Prompt{learned:false}` (provisional)
//! 7. else                                     -> `Unknown` (output still arriving: wait)
//!
//! Known prompts go before suffix rules so that what the user *typed* after a real prompt
//! (`<SW>display password:`) can never be mistaken for a password request.
//!
//! Prompt learning: [`Classifier::observe`] counts a prompt as seen only when new bytes arrived
//! since the previous observation (`activity`), so polling an idle session does not promote it.
//! Two sightings, or [`Classifier::seed_hostname`], make it known. A known host also makes
//! its other views known (`<SW>` -> `[SW-Vlan-interface1]`, `SW(config)#`).

use std::collections::BTreeMap;

use crate::engine::Snapshot;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenState {
    /// Waiting at a prompt, nothing typed. `learned == false`: shape matched but not confirmed.
    Prompt { prompt: String, learned: bool },
    /// Prompt followed by pending (typed or echoed) input. `input` keeps trailing spaces.
    PromptWithInput { prompt: String, input: String, learned: bool },
    Pager,
    /// `[Y/N]`, `[confirm]`, ... `default`: answer taken by a bare Enter, when the text says so.
    Confirm { question: String, default: Option<bool> },
    /// Free input with a default shown in brackets: `Please input the file name(*.cfg)[flash:/startup.cfg]`.
    Input { label: String, default: String },
    Password { label: String },
    Login { label: String },
    /// `Press any key to continue`.
    AnyKey,
    FullScreen,
    /// Nothing recognisable (output in flight, blank line, banner text). Keep waiting.
    Unknown { line: String },
}

impl ScreenState {
    /// Name used by `expect.state` in fixtures.
    pub fn fixture_state(&self) -> &'static str {
        match self {
            ScreenState::Prompt { .. } | ScreenState::PromptWithInput { .. } => "IDLE",
            ScreenState::Pager => "PAGING",
            ScreenState::Confirm { .. } | ScreenState::Input { .. } | ScreenState::AnyKey => "AWAIT_INPUT",
            ScreenState::Password { .. } => "LOGIN_PASSWORD",
            ScreenState::Login { .. } => "LOGIN_USER",
            ScreenState::FullScreen => "FULLSCREEN",
            ScreenState::Unknown { .. } => "BUSY",
        }
    }

    pub fn prompt(&self) -> Option<&str> {
        match self {
            ScreenState::Prompt { prompt, .. } | ScreenState::PromptWithInput { prompt, .. } => Some(prompt),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Angle,
    Square,
    Suffix,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Split {
    prompt: String,
    input: String,
    host: String,
    kind: Kind,
}

// ------------------------------------------------------------------ structural prompt split

const TERMINATORS: [char; 4] = ['#', '>', '$', '%'];
const MAX_PROMPT: usize = 80;

fn host_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '.' | '-' | '@' | ':' | '~' | '/' | '\\' | '+')
}

/// Split `line` (exact cells up to the cursor) into prompt + pending input, by shape only.
fn split_structural(line: &str) -> Option<Split> {
    let first = line.chars().next()?;
    match first {
        '<' => {
            let end = line.find('>')?;
            let inner = &line[1..end];
            if end > MAX_PROMPT || inner.is_empty() || inner.contains(['<', ' ']) {
                return None;
            }
            Some(Split { prompt: line[..=end].into(), input: line[end + 1..].into(), host: inner.into(), kind: Kind::Angle })
        }
        '[' => {
            let end = line.find(']')?;
            let inner = &line[1..end];
            if end > MAX_PROMPT || inner.is_empty() || inner.contains('[') {
                return None;
            }
            let lower = inner.to_ascii_lowercase();
            if matches!(lower.as_str(), "y/n" | "yes/no" | "confirm" | "y/n/a") {
                return None; // an answer hint, not a prompt
            }
            if !inner.contains(' ') {
                // Comware / VRP system view: [SW], [SW-Vlan-interface1], [~SW], [*SW]
                let host = inner.trim_start_matches(['~', '*']);
                return Some(Split { prompt: line[..=end].into(), input: line[end + 1..].into(), host: host.into(), kind: Kind::Square });
            }
            // Linux: [root@host ~]#
            let rest = &line[end + 1..];
            let t = rest.chars().next()?;
            if inner.contains('@') && TERMINATORS.contains(&t) {
                let mut p_end = end + 1 + t.len_utf8();
                if line[p_end..].starts_with(' ') {
                    p_end += 1;
                }
                return Some(Split { prompt: line[..p_end].into(), input: line[p_end..].into(), host: line[..p_end].trim_end().into(), kind: Kind::Suffix });
            }
            None
        }
        _ => split_suffix(line),
    }
}

/// `host#`, `host>`, `host(config-if)#`, `user@host:~/dir$ `, `PS C:\x>`, `C:\Users\x>`
fn split_suffix(line: &str) -> Option<Split> {
    let (ps, body) = match line.strip_prefix("PS ") {
        Some(r) => ("PS ", r),
        None => ("", line),
    };
    let host_end = body.char_indices().find(|(_, c)| !host_char(*c)).map_or(body.len(), |(i, _)| i);
    if host_end == 0 {
        return None;
    }
    let host = &body[..host_end];
    let mut pos = host_end;
    // optional (mode) group, Cisco / Huawei-in-cisco-style
    if body[pos..].starts_with('(') {
        let close = body[pos..].find(')')?;
        pos += close + 1;
    }
    let t = body[pos..].chars().next()?;
    if !TERMINATORS.contains(&t) {
        return None;
    }
    pos += t.len_utf8();
    if body[pos..].starts_with(' ') {
        pos += 1;
    }
    let plen = ps.len() + pos;
    if plen > MAX_PROMPT {
        return None;
    }
    let hostkey = if ps.is_empty() && body[host_end..].starts_with('(') {
        host.to_string()
    } else if t == '$' || !ps.is_empty() || host.contains(['@', ':', '\\', '/']) {
        line[..plen].trim_end().to_string() // Linux / PowerShell / DOS: the whole prompt is the identity
    } else {
        host.to_string()
    };
    Some(Split { prompt: line[..plen].into(), input: line[plen..].into(), host: hostkey, kind: Kind::Suffix })
}

// ------------------------------------------------------------------ suffix rules

fn is_pager(t: &str) -> bool {
    let l = t.trim().to_ascii_lowercase();
    if l.len() > 60 {
        return false;
    }
    let core = l.trim_matches(|c: char| c == '-' || c == ' ');
    // "---- More ----", "--More--", "-- More --", "--More-- (45%)"
    let Some(rest) = core.strip_prefix("more") else { return false };
    l.starts_with('-')
        && core.len() <= 24
        && !rest.starts_with(|c: char| c.is_alphabetic())
        && (l.trim_end().ends_with(['-', ')']))
}

fn ends_with_any(l: &str, set: &[&str]) -> bool {
    set.iter().any(|s| l.ends_with(s))
}

fn classify_suffix(line: &str) -> Option<ScreenState> {
    let t = line.trim_end();
    if t.is_empty() {
        return None;
    }
    let l = t.to_lowercase();

    // Password / Enable Secret: the label ends with ':' and names a secret.
    if ends_with_any(&l, &[":", "：", ": "])
        && ["password", "passphrase", "secret", "密码", "口令", "pin"]
            .iter()
            .any(|k| l.contains(k))
    {
        return Some(ScreenState::Password { label: t.into() });
    }
    // Login
    if ends_with_any(&l, &["login:", "username:", "user name:", "user:", "login as:", "用户名:", "用户名：", "账号:"]) {
        return Some(ScreenState::Login { label: t.into() });
    }
    // Confirm
    let (yn, default) = confirm_hint(&l, t);
    if yn {
        return Some(ScreenState::Confirm { question: t.into(), default });
    }
    // "(To leave the existing filename unchanged, press the enter key):" is an input whose
    // default is "whatever exists"; a bare Enter answers it. (3rd kind of H3C `save` prompt.)
    if l.contains("press") && l.contains("enter") && ends_with_any(&l, &["):", ":", "：", "?"]) {
        return Some(ScreenState::Input { label: t.into(), default: String::new() });
    }
    // Press any key
    if l.contains("press any key") || l.contains("press enter") || l.contains("press return") || l.contains("按任意键") {
        return Some(ScreenState::AnyKey);
    }
    // Input with default in brackets: text[default] , ...(*.cfg)[flash:/startup.cfg]: ,
    // Cisco IOS: "Address or name of remote host [192.168.1.1]?", "Address or name of remote host []?"
    let has_prompt_punct = ends_with_any(&l, &[":", "：", "?"]);
    let core = t.trim_end_matches([':', '?', '：']);
    if core.ends_with(']') {
        if let Some(open) = core.rfind('[') {
            let default = &core[open + 1..core.len() - 1];
            let label = core[..open].trim_end();
            let valid_default = (!default.is_empty() && !default.contains(' '))
                || (default.is_empty() && has_prompt_punct);
            if open > 0 && !label.is_empty() && valid_default && label.chars().any(|c| c.is_alphabetic()) {
                return Some(ScreenState::Input { label: t.into(), default: default.into() });
            }
        }
    }
    // Interactive setup wizard / copy / transfer questions without bracketed defaults
    if has_prompt_punct
        && (l.starts_with("enter ")
            || l.starts_with("would you like ")
            || l.starts_with("configure ")
            || l.starts_with("select ")
            || l.starts_with("address or name of")
            || l.starts_with("destination filename")
            || l.starts_with("source filename")
            || l.starts_with("delete filename")
            || l.starts_with("please input")
            || l.contains("initial configuration dialog"))
    {
        return Some(ScreenState::Input {
            label: t.into(),
            default: String::new(),
        });
    }
    None
}

/// (is a yes/no question, answer a bare Enter gives)
fn confirm_hint(l: &str, original: &str) -> (bool, Option<bool>) {
    const HINTS: [&str; 8] = ["[y/n]", "(y/n)", "[yes/no]", "(yes/no)", "[y/n/a]", "[confirm]", "y/n]", "y/n)"];
    if !HINTS.iter().any(|h| l.contains(h)) {
        return (false, None);
    }
    // must be the last thing on the line (optionally followed by ':' '?' ' ')
    let tail = l.trim_end_matches([':', '?', ' ', '：']);
    if !HINTS.iter().any(|h| tail.ends_with(h)) {
        return (false, None);
    }
    if l.contains("[confirm]") {
        return (true, Some(true));
    }
    let o = original.trim_end().trim_end_matches([':', '?', ' ', '：']);
    let default = if o.ends_with("[Y/n]") || o.ends_with("(Y/n)") {
        Some(true)
    } else if o.ends_with("[y/N]") || o.ends_with("(y/N)") {
        Some(false)
    } else {
        None
    };
    (true, default)
}

// ------------------------------------------------------------------ classifier

#[derive(Debug, Default)]
pub struct Classifier {
    /// Known hostnames (family keys).
    hosts: BTreeMap<String, u32>,
    /// Sightings of provisional prompts.
    pending: BTreeMap<String, u32>,
    last_bare: Option<String>,
}

const LEARN_AFTER: u32 = 2;

impl Classifier {
    pub fn new() -> Self {
        Self::default()
    }

    /// Trust this hostname from the start (e.g. from the fixture `setup.hostname`, a prior
    /// session, or the profile). Learns the whole family: `<h>`, `[h...]`, `h#`, `h(config)#`.
    pub fn seed_hostname(&mut self, host: &str) {
        self.hosts.insert(host.to_string(), LEARN_AFTER);
    }

    pub fn known_hosts(&self) -> Vec<String> {
        self.hosts.keys().cloned().collect()
    }

    fn is_known(&self, s: &Split) -> bool {
        if self.hosts.contains_key(&s.host) {
            return true;
        }
        // Comware views: [SW-TEST-01-Vlan-interface1] is host SW-TEST-01 + "-" + view name.
        s.kind == Kind::Square && self.hosts.keys().any(|h| s.host.strip_prefix(h.as_str()).is_some_and(|r| r.starts_with('-')))
    }

    /// Pure classification of `snap`. Does not learn.
    pub fn classify(&self, snap: &Snapshot) -> ScreenState {
        self.classify_inner(snap).0
    }

    fn classify_inner(&self, snap: &Snapshot) -> (ScreenState, Option<Split>) {
        if snap.alt_screen {
            return (ScreenState::FullScreen, None);
        }
        let line = snap.line_to_cursor.as_str();
        if line.trim().is_empty() {
            return (ScreenState::Unknown { line: String::new() }, None);
        }
        if is_pager(line) {
            return (ScreenState::Pager, None);
        }
        let split = split_structural(line);
        if let Some(s) = &split {
            if self.is_known(s) {
                return (Self::prompt_state(s, true), split);
            }
        }
        if let Some(st) = classify_suffix(line) {
            return (st, None);
        }
        if let Some(s) = &split {
            return (Self::prompt_state(s, false), split);
        }
        (ScreenState::Unknown { line: line.trim_end().into() }, None)
    }

    fn prompt_state(s: &Split, learned: bool) -> ScreenState {
        if s.input.is_empty() {
            ScreenState::Prompt { prompt: s.prompt.clone(), learned }
        } else {
            ScreenState::PromptWithInput { prompt: s.prompt.clone(), input: s.input.clone(), learned }
        }
    }

    /// Classify and learn. `activity`: new bytes arrived since the previous call (idle polling
    /// must pass `false`). A provisional prompt seen twice with activity in between becomes known.
    pub fn observe(&mut self, snap: &Snapshot, activity: bool) -> ScreenState {
        let (state, split) = self.classify_inner(snap);
        match (&state, split) {
            (ScreenState::Prompt { learned: false, .. } | ScreenState::PromptWithInput { learned: false, .. }, Some(s)) => {
                let bare = matches!(state, ScreenState::Prompt { .. });
                let counted = activity || self.last_bare.as_deref() != Some(s.prompt.as_str());
                if counted {
                    let n = self.pending.entry(s.host.clone()).or_insert(0);
                    *n += 1;
                    if *n >= LEARN_AFTER {
                        self.pending.remove(&s.host);
                        self.hosts.insert(s.host.clone(), LEARN_AFTER);
                        // report the now-known state
                        let st = Self::prompt_state(&s, true);
                        self.last_bare = bare.then(|| s.prompt.clone());
                        return st;
                    }
                }
                self.last_bare = bare.then(|| s.prompt.clone());
            }
            _ => self.last_bare = None,
        }
        state
    }
}
