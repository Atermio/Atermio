//! Streaming Telnet protocol filter (RFC 854/855/857/858/1073/1091).
//!
//! Sits between `Transport::read` (raw bytes) and the charset decoder:
//!
//! ```text
//!   raw bytes ──▶ TelnetFilter::feed ──▶ Output { data, replies }
//!                                          │        └─▶ transport.write_all (negotiation answers)
//!                                          └─▶ decoder ─▶ ScreenEngine
//! ```
//!
//! * Strips IAC commands and subnegotiations, un-escapes `IAC IAC` to 0xFF.
//! * `CR NUL` becomes `CR` (RFC 854). `CR LF` is untouched. Works across chunk boundaries.
//! * Answers option negotiation with a deliberately small policy (see [`TelnetConfig`]) and
//!   never answers a state it is already in, so two lazy peers cannot loop.
//! * Never panics on garbage: unknown commands are dropped.

pub const IAC: u8 = 255;
pub const DONT: u8 = 254;
pub const DO: u8 = 253;
pub const WONT: u8 = 252;
pub const WILL: u8 = 251;
pub const SB: u8 = 250;
pub const SE: u8 = 240;

pub const OPT_BINARY: u8 = 0;
pub const OPT_ECHO: u8 = 1;
pub const OPT_SGA: u8 = 3;
pub const OPT_TTYPE: u8 = 24;
pub const OPT_NAWS: u8 = 31;

const TTYPE_IS: u8 = 0;
const TTYPE_SEND: u8 = 1;
/// Cap on a subnegotiation body, so a peer that never sends SE cannot grow memory.
const MAX_SB: usize = 512;

#[derive(Debug, Clone)]
pub struct TelnetConfig {
    /// Terminal type reported for `SB TTYPE SEND`.
    pub terminal_type: String,
    /// Window size (cols, rows) reported through NAWS. `None`: refuse NAWS.
    pub window: Option<(u16, u16)>,
}

impl Default for TelnetConfig {
    fn default() -> Self {
        TelnetConfig { terminal_type: "xterm".into(), window: Some((200, 50)) }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Output {
    /// Application data, IAC removed, `CR NUL` normalised to `CR`.
    pub data: Vec<u8>,
    /// Bytes to write back to the peer (negotiation answers). Must not be echoed to the screen.
    pub replies: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum St {
    Data,
    Iac,
    Neg(u8),
    Sb,
    SbIac,
}

#[derive(Debug)]
pub struct TelnetFilter {
    cfg: TelnetConfig,
    st: St,
    after_cr: bool,
    sb: Vec<u8>,
    /// Options WE enabled (we sent WILL, peer agreed / asked DO).
    local: [bool; 256],
    /// Options the PEER enabled (peer sent WILL, we agreed with DO).
    remote: [bool; 256],
}

impl TelnetFilter {
    pub fn new(cfg: TelnetConfig) -> Self {
        TelnetFilter { cfg, st: St::Data, after_cr: false, sb: Vec::new(), local: [false; 256], remote: [false; 256] }
    }

    pub fn naws_active(&self) -> bool {
        self.local[OPT_NAWS as usize]
    }

    /// Update the window size. Returns the `SB NAWS` bytes to send now if NAWS is active.
    pub fn set_window(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        self.cfg.window = Some((cols, rows));
        if self.naws_active() {
            self.naws_bytes()
        } else {
            Vec::new()
        }
    }

    pub fn feed(&mut self, raw: &[u8]) -> Output {
        let mut out = Output::default();
        for &b in raw {
            match self.st {
                St::Data => {
                    if b == IAC {
                        self.st = St::Iac;
                    } else if self.after_cr && b == 0 {
                        self.after_cr = false; // CR NUL -> CR
                    } else {
                        self.after_cr = b == b'\r';
                        out.data.push(b);
                    }
                }
                St::Iac => match b {
                    IAC => {
                        out.data.push(IAC);
                        self.after_cr = false;
                        self.st = St::Data;
                    }
                    WILL | WONT | DO | DONT => self.st = St::Neg(b),
                    SB => {
                        self.sb.clear();
                        self.st = St::Sb;
                    }
                    _ => self.st = St::Data, // NOP, GA, AYT, ... : dropped
                },
                St::Neg(cmd) => {
                    self.negotiate(cmd, b, &mut out.replies);
                    self.st = St::Data;
                }
                St::Sb => {
                    if b == IAC {
                        self.st = St::SbIac;
                    } else if self.sb.len() < MAX_SB {
                        self.sb.push(b);
                    }
                }
                St::SbIac => match b {
                    SE => {
                        self.subnegotiate(&mut out.replies);
                        self.st = St::Data;
                    }
                    IAC => {
                        if self.sb.len() < MAX_SB {
                            self.sb.push(IAC);
                        }
                        self.st = St::Sb;
                    }
                    _ => self.st = St::Data, // malformed: abandon the subnegotiation
                },
            }
        }
        out
    }

    fn negotiate(&mut self, cmd: u8, opt: u8, reply: &mut Vec<u8>) {
        let i = opt as usize;
        match cmd {
            // Peer offers to do `opt` itself. Accept the ones that make a line-mode client work.
            WILL => {
                let want = matches!(opt, OPT_ECHO | OPT_SGA);
                if want && !self.remote[i] {
                    self.remote[i] = true;
                    reply.extend_from_slice(&[IAC, DO, opt]);
                } else if !want && self.remote[i] {
                    self.remote[i] = false;
                    reply.extend_from_slice(&[IAC, DONT, opt]);
                } else if !want {
                    reply.extend_from_slice(&[IAC, DONT, opt]);
                }
            }
            WONT => {
                if self.remote[i] {
                    self.remote[i] = false;
                    reply.extend_from_slice(&[IAC, DONT, opt]);
                }
            }
            // Peer asks us to do `opt`.
            DO => {
                let can = match opt {
                    OPT_TTYPE | OPT_SGA => true,
                    OPT_NAWS => self.cfg.window.is_some(),
                    _ => false,
                };
                if can {
                    if !self.local[i] {
                        self.local[i] = true;
                        reply.extend_from_slice(&[IAC, WILL, opt]);
                        if opt == OPT_NAWS {
                            reply.extend(self.naws_bytes());
                        }
                    }
                } else {
                    // Always refuse what we cannot do (also when asked repeatedly: harmless).
                    self.local[i] = false;
                    reply.extend_from_slice(&[IAC, WONT, opt]);
                }
            }
            DONT if self.local[i] => {
                self.local[i] = false;
                reply.extend_from_slice(&[IAC, WONT, opt]);
            }
            _ => {}
        }
    }

    fn subnegotiate(&mut self, reply: &mut Vec<u8>) {
        if self.sb.first() == Some(&OPT_TTYPE) && self.sb.get(1) == Some(&TTYPE_SEND) && self.local[OPT_TTYPE as usize] {
            reply.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_IS]);
            reply.extend(self.cfg.terminal_type.bytes().filter(|b| *b != IAC));
            reply.extend_from_slice(&[IAC, SE]);
        }
    }

    fn naws_bytes(&self) -> Vec<u8> {
        let (cols, rows) = self.cfg.window.unwrap_or((80, 24));
        let mut v = vec![IAC, SB, OPT_NAWS];
        for b in cols.to_be_bytes().into_iter().chain(rows.to_be_bytes()) {
            v.push(b);
            if b == IAC {
                v.push(IAC); // IAC inside a subnegotiation is doubled
            }
        }
        v.extend_from_slice(&[IAC, SE]);
        v
    }
}

/// Escape application data before sending: `IAC` -> `IAC IAC`, and a bare `CR` -> `CR NUL`
/// (what a Telnet client puts on the wire when the user presses Enter in non-binary mode).
pub fn encode_outgoing(data: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(data.len() + 2);
    let mut i = 0;
    while i < data.len() {
        let b = data[i];
        v.push(b);
        if b == IAC {
            v.push(IAC);
        } else if b == b'\r' && data.get(i + 1) != Some(&b'\n') {
            v.push(0);
        }
        i += 1;
    }
    v
}
