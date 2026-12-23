//! Streaming charset decoder: device bytes -> UTF-8 bytes for the screen engine.
//!
//! Chinese devices often use GBK. A multibyte character split across two reads is held until
//! its second half arrives. Malformed input becomes U+FFFD instead of an error.

use encoding_rs::{Decoder, Encoding, GBK, UTF_8};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Charset {
    #[default]
    Utf8,
    Gbk,
}

impl Charset {
    fn encoding(self) -> &'static Encoding {
        match self {
            Charset::Utf8 => UTF_8,
            Charset::Gbk => GBK,
        }
    }
}

pub struct CharsetDecoder {
    dec: Decoder,
}

impl std::fmt::Debug for CharsetDecoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CharsetDecoder")
    }
}

impl CharsetDecoder {
    pub fn new(cs: Charset) -> Self {
        CharsetDecoder { dec: cs.encoding().new_decoder_without_bom_handling() }
    }

    pub fn decode(&mut self, bytes: &[u8]) -> Vec<u8> {
        let cap = self.dec.max_utf8_buffer_length(bytes.len()).unwrap_or(bytes.len() * 3 + 16);
        let mut out = String::with_capacity(cap);
        let (_res, _read, _errors) = self.dec.decode_to_string(bytes, &mut out, false);
        out.into_bytes()
    }
}
