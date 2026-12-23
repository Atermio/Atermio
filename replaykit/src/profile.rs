//! Per-vendor behaviour: how to clear a half-typed line, how to page, how to turn paging off.
//!
//! Defaults come from what was observed on real devices (H3C Comware 7) or documented
//! behaviour (Huawei VRP, Cisco IOS, bash). Unverified keys are NOT in the default chains:
//! on H3C/Huawei, Ctrl-K is deliberately absent (reported to disconnect the session) and
//! Ctrl-X (clear line) is left out until a capture confirms it.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClearStep {
    /// Send these bytes as they are (e.g. Ctrl-U).
    Keys(Vec<u8>),
    /// One backspace per CHARACTER of pending input (not per column: a wide char is one
    /// backspace), plus `margin`. Margin 0 on Comware: an extra backspace on an empty buffer
    /// makes the device BEL.
    ExactBackspaces { margin: usize },
    /// Ctrl-C: abort the line. Last resort, the device prints a fresh prompt.
    CtrlC,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PagerSpec {
    /// Key for the next page.
    pub next: Vec<u8>,
    /// Key that stops the output (used when a page limit is hit or a pager is stuck).
    pub quit: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VendorProfile {
    pub name: String,
    /// Bytes that submit a line.
    pub enter: Vec<u8>,
    /// Byte the device understands as backspace (H3C/Huawei/Cisco `0x08`, Linux `0x7f`).
    pub backspace: u8,
    pub clear: Vec<ClearStep>,
    pub pager: PagerSpec,
    /// Session-level commands run once on the AI channel after login. Never on the user's view
    /// of the terminal: the user's own paging preference is not changed.
    pub paging_disable: Vec<String>,
    /// Live help key (`?`): a key press, not a line.
    pub help_key: Option<u8>,
}

impl VendorProfile {
    pub fn h3c() -> Self {
        VendorProfile {
            name: "h3c".into(),
            enter: b"\r".to_vec(),
            backspace: 0x08,
            clear: vec![ClearStep::ExactBackspaces { margin: 0 }, ClearStep::CtrlC],
            pager: PagerSpec { next: b" ".to_vec(), quit: vec![0x03] },
            paging_disable: vec!["screen-length disable".into()],
            help_key: Some(b'?'),
        }
    }

    pub fn huawei() -> Self {
        VendorProfile {
            name: "huawei".into(),
            paging_disable: vec!["screen-length 0 temporary".into()],
            ..Self::h3c()
        }
    }

    pub fn cisco() -> Self {
        VendorProfile {
            name: "cisco".into(),
            enter: b"\r".to_vec(),
            backspace: 0x08,
            clear: vec![ClearStep::Keys(vec![0x15]), ClearStep::ExactBackspaces { margin: 0 }, ClearStep::CtrlC],
            pager: PagerSpec { next: b" ".to_vec(), quit: b"q".to_vec() },
            paging_disable: vec!["terminal length 0".into()],
            help_key: Some(b'?'),
        }
    }

    pub fn ruijie() -> Self {
        VendorProfile {
            name: "ruijie".into(),
            enter: b"\r".to_vec(),
            backspace: 0x08,
            clear: vec![ClearStep::Keys(vec![0x15]), ClearStep::ExactBackspaces { margin: 0 }, ClearStep::CtrlC],
            pager: PagerSpec { next: b" ".to_vec(), quit: b"q".to_vec() },
            paging_disable: vec!["terminal length 0".into()],
            help_key: Some(b'?'),
        }
    }

    pub fn linux() -> Self {
        VendorProfile {
            name: "linux".into(),
            enter: b"\r".to_vec(),
            backspace: 0x7f,
            clear: vec![ClearStep::Keys(vec![0x15]), ClearStep::ExactBackspaces { margin: 0 }, ClearStep::CtrlC],
            pager: PagerSpec { next: b" ".to_vec(), quit: b"q".to_vec() },
            paging_disable: vec![],
            help_key: None,
        }
    }

    pub fn by_name(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "h3c" | "comware" => Some(Self::h3c()),
            "huawei" | "vrp" => Some(Self::huawei()),
            "cisco" | "ios" => Some(Self::cisco()),
            "ruijie" | "rgos" => Some(Self::ruijie()),
            "linux" | "unix" | "bash" => Some(Self::linux()),
            _ => None,
        }
    }

    /// Bytes to send for a clear step, given the pending input.
    pub fn clear_bytes(&self, step: &ClearStep, pending_input: &str) -> Vec<u8> {
        match step {
            ClearStep::Keys(k) => k.clone(),
            ClearStep::ExactBackspaces { margin } => vec![self.backspace; pending_input.chars().count() + margin],
            ClearStep::CtrlC => vec![0x03],
        }
    }
}
