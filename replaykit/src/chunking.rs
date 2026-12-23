//! Chunking strategies: how one recorded `rx` event is cut into `read` results.
//!
//! The same recording must produce the same final screen / state under every
//! strategy. That invariant is what catches "newline split across TCP packets",
//! "IAC split across packets" and "multibyte char split across packets" bugs.
//!
//! Chunking never merges bytes of different events, so recorded timing stays meaningful.

use std::collections::BTreeSet;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub enum ChunkSpec {
    /// Deliver each event as recorded.
    Recorded,
    /// One byte per read.
    Bytewise,
    /// Chunk length uniformly in `1..=max`, deterministic for a given seed.
    Random { seed: u64, max: usize },
    /// Cut before and after every `\r` and `\n`.
    SplitAtCrLf,
    /// Cut before ESC, after ESC, and after `ESC [`.
    SplitAtEsc,
    /// Cut before 0xFF (Telnet IAC), after it, and after the command byte.
    SplitAtIac,
}

impl ChunkSpec {
    /// Strategies used when a fixture does not list its own.
    pub fn default_plans() -> Vec<ChunkSpec> {
        vec![
            ChunkSpec::Recorded,
            ChunkSpec::Bytewise,
            ChunkSpec::Random { seed: 1, max: 8 },
            ChunkSpec::Random { seed: 2, max: 3 },
            ChunkSpec::SplitAtCrLf,
            ChunkSpec::SplitAtEsc,
            ChunkSpec::SplitAtIac,
        ]
    }

    /// Cut `data` into chunks. `salt` (use the event index) makes random cuts differ
    /// between events while staying reproducible. Empty input yields no chunks.
    pub fn split(&self, data: &[u8], salt: u64) -> Vec<Vec<u8>> {
        if data.is_empty() {
            return Vec::new();
        }
        let len = data.len();
        let mut cuts: BTreeSet<usize> = BTreeSet::new();
        let add = |i: usize, cuts: &mut BTreeSet<usize>| {
            if i > 0 && i < len {
                cuts.insert(i);
            }
        };

        match *self {
            ChunkSpec::Recorded => return vec![data.to_vec()],
            ChunkSpec::Bytewise => {
                for i in 1..len {
                    cuts.insert(i);
                }
            }
            ChunkSpec::Random { seed, max } => {
                let max = max.max(1);
                let mut rng = SplitMix64(seed ^ salt.wrapping_add(1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
                let mut pos = 0usize;
                loop {
                    pos += 1 + (rng.next() as usize % max);
                    if pos >= len {
                        break;
                    }
                    cuts.insert(pos);
                }
            }
            ChunkSpec::SplitAtCrLf => {
                for (i, &b) in data.iter().enumerate() {
                    if b == b'\r' || b == b'\n' {
                        add(i, &mut cuts);
                        add(i + 1, &mut cuts);
                    }
                }
            }
            ChunkSpec::SplitAtEsc => {
                for (i, &b) in data.iter().enumerate() {
                    if b == 0x1b {
                        add(i, &mut cuts);
                        add(i + 1, &mut cuts);
                        if data.get(i + 1) == Some(&b'[') {
                            add(i + 2, &mut cuts);
                        }
                    }
                }
            }
            ChunkSpec::SplitAtIac => {
                for (i, &b) in data.iter().enumerate() {
                    if b == 0xFF {
                        add(i, &mut cuts);
                        add(i + 1, &mut cuts);
                        add(i + 2, &mut cuts);
                    }
                }
            }
        }

        let mut out = Vec::with_capacity(cuts.len() + 1);
        let mut start = 0;
        for c in cuts {
            out.push(data[start..c].to_vec());
            start = c;
        }
        out.push(data[start..].to_vec());
        out
    }
}

/// Small deterministic PRNG so test runs are reproducible without extra dependencies.
struct SplitMix64(u64);
impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

impl fmt::Display for ChunkSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ChunkSpec::Recorded => write!(f, "recorded"),
            ChunkSpec::Bytewise => write!(f, "bytewise"),
            ChunkSpec::Random { seed, max } => write!(f, "random:{seed}:{max}"),
            ChunkSpec::SplitAtCrLf => write!(f, "split_at_cr_lf"),
            ChunkSpec::SplitAtEsc => write!(f, "split_at_esc"),
            ChunkSpec::SplitAtIac => write!(f, "split_at_iac"),
        }
    }
}

impl FromStr for ChunkSpec {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "recorded" => Ok(ChunkSpec::Recorded),
            "bytewise" => Ok(ChunkSpec::Bytewise),
            "split_at_cr_lf" => Ok(ChunkSpec::SplitAtCrLf),
            "split_at_esc" => Ok(ChunkSpec::SplitAtEsc),
            "split_at_iac" => Ok(ChunkSpec::SplitAtIac),
            _ => {
                // random:<seed>[:<max>]
                let mut it = s.split(':');
                if it.next() != Some("random") {
                    return Err(format!("unknown chunking strategy `{s}`"));
                }
                let seed = it
                    .next()
                    .ok_or_else(|| format!("`{s}`: missing seed"))?
                    .parse::<u64>()
                    .map_err(|e| format!("`{s}`: bad seed: {e}"))?;
                let max = match it.next() {
                    Some(m) => m.parse::<usize>().map_err(|e| format!("`{s}`: bad max: {e}"))?,
                    None => 8,
                };
                if it.next().is_some() || max == 0 {
                    return Err(format!("`{s}`: expected random:<seed>[:<max>=1..]"));
                }
                Ok(ChunkSpec::Random { seed, max })
            }
        }
    }
}

impl TryFrom<String> for ChunkSpec {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        s.parse()
    }
}

impl From<ChunkSpec> for String {
    fn from(c: ChunkSpec) -> String {
        c.to_string()
    }
}
