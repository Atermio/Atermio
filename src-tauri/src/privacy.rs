//! Per-request LLM privacy sanitizer for Atermio.
//!
//! Masks sensitive credentials, keys, tokens, REPL connection passwords, and RFC1918
//! private IPv4 addresses before dispatching live terminal snapshots or tool results
//! to external LLM providers, and restores ONLY placeholders generated during the
//! current request.
//!
//! Placeholder format: `__REDACTED_RT_<TYPE>_<N>__` (distinct from frontend
//! `PrivacyMasker` placeholders `__REDACTED_<TYPE>_<n>__`).

use std::collections::HashMap;

/// Per-request bidirectional secret masker and restorer.
#[derive(Debug, Clone)]
pub struct RequestSanitizer {
    enabled: bool,
    secret_to_placeholder: HashMap<String, String>,
    placeholder_to_secret: HashMap<String, String>,
    /// Context-dependent secrets (passwords, credentials) that may reappear later
    /// without their original flag/clause prefix.
    reusable_secrets: Vec<String>,
    counter: usize,
}

impl RequestSanitizer {
    /// Creates a new per-request sanitizer.
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            secret_to_placeholder: HashMap::new(),
            placeholder_to_secret: HashMap::new(),
            reusable_secrets: Vec::new(),
            counter: 0,
        }
    }

    /// Returns whether masking/restoration is enabled for this request.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Returns the number of distinct secrets registered in this request.
    pub fn mask_count(&self) -> usize {
        self.placeholder_to_secret.len()
    }

    /// Registers a secret under `kind` (e.g. `PWD`, `PRIVATE_IP`) and returns its
    /// deterministic placeholder for this request.
    fn register_secret(&mut self, raw: &str, kind: &str, reusable: bool) -> String {
        if raw.is_empty() || raw.contains("__REDACTED_") {
            return raw.to_string();
        }
        if let Some(existing) = self.secret_to_placeholder.get(raw) {
            return existing.clone();
        }
        self.counter += 1;
        let placeholder = format!("__REDACTED_RT_{}_{}__", kind, self.counter);
        self.secret_to_placeholder
            .insert(raw.to_string(), placeholder.clone());
        self.placeholder_to_secret
            .insert(placeholder.clone(), raw.to_string());
        if reusable && raw.len() >= 4 {
            self.reusable_secrets.push(raw.to_string());
        }
        placeholder
    }

    /// Masks sensitive credentials, REPL passwords, tokens, keys, and RFC1918 private IPs.
    /// Idempotent on already-masked text (preserving both frontend and backend placeholders).
    pub fn mask(&mut self, text: &str) -> String {
        if !self.enabled || text.is_empty() {
            return text.to_string();
        }

        let mut masked = self.mask_reusable_known_secrets(text);
        masked = self.mask_pem_private_keys(&masked);
        masked = self.mask_otp_and_scratch_secrets(&masked);
        masked = self.mask_url_credentials(&masked);
        masked = self.mask_sql_identified_by(&masked);
        masked = self.mask_sql_set_password(&masked);
        masked = self.mask_sql_password_literal(&masked);
        masked = self.mask_oracle_connect_creds(&masked);
        masked = self.mask_redis_auth(&masked);
        masked = self.mask_cli_flag_credentials(&masked);
        masked = self.mask_short_p_flag(&masked);
        masked = self.mask_bearer_tokens(&masked);
        masked = self.mask_known_api_keys(&masked);
        masked = self.mask_env_assignments(&masked);
        masked = self.mask_private_ipv4(&masked);
        masked
    }

    /// Restores placeholders minted by this `RequestSanitizer` instance back to their
    /// original values. Placeholders from other requests or the frontend are left untouched.
    pub fn restore(&self, text: &str) -> String {
        if !self.enabled || self.placeholder_to_secret.is_empty() || !text.contains("__REDACTED_RT_")
        {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut cursor = 0usize;
        while let Some(rel) = text[cursor..].find("__REDACTED_RT_") {
            let pos = cursor + rel;
            out.push_str(&text[cursor..pos]);
            if let Some(tok_len) = redacted_token_len_at(text, pos) {
                let tok = &text[pos..pos + tok_len];
                if let Some(secret) = self.placeholder_to_secret.get(tok) {
                    out.push_str(secret);
                    cursor = pos + tok_len;
                    continue;
                }
            }
            out.push_str("__REDACTED_RT_");
            cursor = pos + "__REDACTED_RT_".len();
        }
        out.push_str(&text[cursor..]);
        out
    }

    /// Returns `true` if `text` contains any `__REDACTED_` placeholder token (including
    /// frontend `__REDACTED_<TYPE>_<n>__` or cross-request tokens) that this sanitizer
    /// cannot restore.
    pub fn has_unresolved_placeholder(&self, text: &str) -> bool {
        let mut idx = 0usize;
        while let Some(rel) = text[idx..].find("__REDACTED_") {
            let pos = idx + rel;
            if let Some(tok_len) = redacted_token_len_at(text, pos) {
                let tok = &text[pos..pos + tok_len];
                if !self.placeholder_to_secret.contains_key(tok) {
                    return true;
                }
                idx = pos + tok_len;
            } else {
                return true;
            }
        }
        false
    }

    fn mask_reusable_known_secrets(&self, s: &str) -> String {
        if self.reusable_secrets.is_empty() {
            return s.to_string();
        }
        let mut sorted: Vec<&str> = self.reusable_secrets.iter().map(String::as_str).collect();
        sorted.sort_by(|a, b| b.len().cmp(&a.len()));

        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            let rest = &s[i..];
            let mut matched = false;
            for sec in &sorted {
                if rest.starts_with(sec) {
                    let starts_alnum = sec.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false);
                    let ends_alnum = sec.chars().next_back().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false);
                    let ok_before = !starts_alnum
                        || !prev_char(s, i)
                            .map(|c| c.is_ascii_alphanumeric())
                            .unwrap_or(false);
                    let ok_after = !ends_alnum
                        || !next_char(s, i + sec.len())
                            .map(|c| c.is_ascii_alphanumeric())
                            .unwrap_or(false);
                    if ok_before && ok_after {
                        if let Some(ph) = self.secret_to_placeholder.get(*sec) {
                            out.push_str(ph);
                            i += sec.len();
                            matched = true;
                            break;
                        }
                    }
                }
            }
            if !matched {
                push_next_char(s, &mut i, &mut out);
            }
        }
        out
    }

    fn mask_pem_private_keys(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if s[i..].starts_with("-----BEGIN ") {
                if let Some(block_end) = find_pem_private_key_end(s, i) {
                    let block = &s[i..block_end];
                    let ph = self.register_secret(block, "PRIVATE_KEY", false);
                    out.push_str(&ph);
                    i = block_end;
                    continue;
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_url_credentials(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if let Some((scheme_start, user_end, pass_start, pass_end, at_pos)) =
                match_url_cred_at(s, i)
            {
                // Verify we haven't already passed `scheme_start`
                if scheme_start == i {
                    let pass = &s[pass_start..pass_end];
                    if !pass.starts_with("__REDACTED_") && !pass.contains("__REDACTED_") {
                        let ph = self.register_secret(pass, "URL_PWD", true);
                        out.push_str(&s[scheme_start..user_end]);
                        out.push(':');
                        out.push_str(&ph);
                        out.push('@');
                        i = at_pos + 1;
                        continue;
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_sql_identified_by(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if starts_with_ci_word(s, i, "identified") {
                if let Some((q_inner_start, q_inner_end, after_quote)) =
                    match_identified_by_secret(s, i)
                {
                    let inner = &s[q_inner_start..q_inner_end];
                    if !inner.is_empty() && !inner.starts_with("__REDACTED_") {
                        let ph = self.register_secret(inner, "PWD", true);
                        out.push_str(&s[i..q_inner_start]);
                        out.push_str(&ph);
                        out.push_str(&s[q_inner_end..after_quote]);
                        i = after_quote;
                        continue;
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_sql_set_password(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if starts_with_ci_word(s, i, "set") {
                if let Some((q_inner_start, q_inner_end, after_quote)) =
                    match_set_password_secret(s, i)
                {
                    let inner = &s[q_inner_start..q_inner_end];
                    if !inner.is_empty() && !inner.starts_with("__REDACTED_") {
                        let ph = self.register_secret(inner, "PWD", true);
                        out.push_str(&s[i..q_inner_start]);
                        out.push_str(&ph);
                        out.push_str(&s[q_inner_end..after_quote]);
                        i = after_quote;
                        continue;
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_sql_password_literal(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if starts_with_ci_word(s, i, "password") {
                let after_kw = i + "password".len();
                let ws_end = skip_horiz_ws(s, after_kw);
                if ws_end > after_kw {
                    if let Some((inner_start, inner_end, after_q)) = scan_quoted_literal(s, ws_end)
                    {
                        let inner = &s[inner_start..inner_end];
                        if !inner.is_empty() && !inner.starts_with("__REDACTED_") {
                            let ph = self.register_secret(inner, "PWD", true);
                            out.push_str(&s[i..inner_start]);
                            out.push_str(&ph);
                            out.push_str(&s[inner_end..after_q]);
                            i = after_q;
                            continue;
                        }
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_oracle_connect_creds(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if let Some((pw_start, pw_end)) = match_oracle_user_pw_at(s, i) {
                let pw = &s[pw_start..pw_end];
                if !pw.is_empty() && !pw.starts_with("__REDACTED_") {
                    let ph = self.register_secret(pw, "PWD", true);
                    out.push_str(&s[i..pw_start]);
                    out.push_str(&ph);
                    i = pw_end;
                    continue;
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_redis_auth(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut pos = 0usize;
        for line in s.split_inclusive('\n') {
            let (body, eol) = if let Some(b) = line.strip_suffix("\r\n") {
                (b, "\r\n")
            } else if let Some(b) = line.strip_suffix('\n') {
                (b, "\n")
            } else {
                (line, "")
            };
            let masked_body = self.mask_redis_auth_line(body);
            out.push_str(&masked_body);
            out.push_str(eol);
            pos += line.len();
        }
        if pos < s.len() {
            out.push_str(&self.mask_redis_auth_line(&s[pos..]));
        }
        out
    }

    fn mask_redis_auth_line(&mut self, line: &str) -> String {
        if let Some((pw_start, pw_end)) = find_redis_auth_password_span(line) {
            let pw = &line[pw_start..pw_end];
            if !pw.is_empty() && !pw.starts_with("__REDACTED_") {
                let ph = self.register_secret(pw, "PWD", true);
                let mut res = String::with_capacity(line.len());
                res.push_str(&line[..pw_start]);
                res.push_str(&ph);
                res.push_str(&line[pw_end..]);
                return res;
            }
        }
        line.to_string()
    }

    fn mask_cli_flag_credentials(&mut self, s: &str) -> String {
        const FLAGS: &[&str] = &[
            "--client-secret",
            "--private-key",
            "--access-key",
            "--auth-token",
            "--password",
            "--api-key",
            "--apikey",
            "--passwd",
            "--secret",
            "--token",
            "--pwd",
            "--key",
        ];

        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }

            let ok_before = i == 0
                || prev_char(s, i)
                    .map(|c| {
                        c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | '\'' | '"' | ',')
                    })
                    .unwrap_or(true);

            let mut handled = false;
            if ok_before && s[i..].starts_with("--") {
                for flag in FLAGS {
                    if starts_with_ci(s, i, flag) {
                        let after_flag = i + flag.len();
                        let sep_start = skip_horiz_ws(s, after_flag);
                        if sep_start >= s.len() {
                            break;
                        }
                        let (val_start, had_eq_or_colon) = match s.as_bytes()[sep_start] {
                            b'=' | b':' => (skip_horiz_ws(s, sep_start + 1), true),
                            _ if sep_start > after_flag => (sep_start, false),
                            _ => break,
                        };
                        if val_start >= s.len() {
                            break;
                        }
                        if let Some((inner_start, inner_end, after_q)) =
                            scan_quoted_literal(s, val_start)
                        {
                            let inner = &s[inner_start..inner_end];
                            if !inner.is_empty() && !inner.starts_with("__REDACTED_") {
                                let ph = self.register_secret(inner, "CREDENTIAL", true);
                                out.push_str(&s[i..inner_start]);
                                out.push_str(&ph);
                                out.push_str(&s[inner_end..after_q]);
                                i = after_q;
                                handled = true;
                            }
                            break;
                        }
                        let val_len = scan_unquoted_cli_val(&s[val_start..]);
                        if val_len > 0 {
                            let val = &s[val_start..val_start + val_len];
                            // If separated only by whitespace and next token is another CLI flag (e.g. `mysql --password -h host`), skip
                            if !had_eq_or_colon && val.starts_with('-') {
                                break;
                            }
                            if !val.starts_with("__REDACTED_") {
                                let ph = self.register_secret(val, "CREDENTIAL", true);
                                out.push_str(&s[i..val_start]);
                                out.push_str(&ph);
                                i = val_start + val_len;
                                handled = true;
                            }
                        }
                        break;
                    }
                }
            }
            if !handled {
                push_next_char(s, &mut i, &mut out);
            }
        }
        out
    }

    fn mask_short_p_flag(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            let ok_before = i == 0
                || prev_char(s, i)
                    .map(|c| {
                        c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | '\'' | '"' | ',')
                    })
                    .unwrap_or(true);

            if ok_before && s[i..].starts_with("-p") {
                let after_p = i + 2;
                if let Some((inner_start, inner_end, after_q)) = scan_quoted_literal(s, after_p) {
                    let inner = &s[inner_start..inner_end];
                    let ok_after = after_q >= s.len()
                        || next_char(s, after_q)
                            .map(|c| c.is_whitespace() || matches!(c, ';' | '&' | '|' | ')'))
                            .unwrap_or(true);
                    if ok_after && inner.len() >= 3 && !inner.starts_with("__REDACTED_") {
                        let ph = self.register_secret(inner, "PWD", true);
                        out.push_str(&s[i..inner_start]);
                        out.push_str(&ph);
                        out.push_str(&s[inner_end..after_q]);
                        i = after_q;
                        continue;
                    }
                } else {
                    let val_len = s[after_p..]
                        .bytes()
                        .take_while(|b| is_short_p_char(*b))
                        .count();
                    let val_end = after_p + val_len;
                    let ok_after = val_end >= s.len()
                        || next_char(s, val_end)
                            .map(|c| c.is_whitespace() || matches!(c, ';' | '&' | '|' | ')'))
                            .unwrap_or(true);
                    if val_len >= 3 && ok_after {
                        let val = &s[after_p..val_end];
                        if !val.starts_with("__REDACTED_") {
                            let ph = self.register_secret(val, "PWD", true);
                            out.push_str("-p");
                            out.push_str(&ph);
                            i = val_end;
                            continue;
                        }
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_bearer_tokens(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if starts_with_ci_word(s, i, "authorization") {
                let after_auth = skip_horiz_ws(s, i + "authorization".len());
                if after_auth < s.len() && s.as_bytes()[after_auth] == b':' {
                    let before_bearer = skip_horiz_ws(s, after_auth + 1);
                    if starts_with_ci(s, before_bearer, "bearer") {
                        let tok_start = skip_horiz_ws(s, before_bearer + "bearer".len());
                        if tok_start > before_bearer + "bearer".len() {
                            let tok_len = scan_bearer_tok(&s[tok_start..]);
                            if tok_len >= 12 {
                                let tok = &s[tok_start..tok_start + tok_len];
                                if !tok.starts_with("__REDACTED_") {
                                    let ph = self.register_secret(tok, "BEARER_TOKEN", true);
                                    out.push_str(&s[i..tok_start]);
                                    out.push_str(&ph);
                                    i = tok_start + tok_len;
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
            if starts_with_ci_word(s, i, "bearer") {
                let after_b = i + "bearer".len();
                let tok_start = skip_horiz_ws(s, after_b);
                if tok_start > after_b {
                    let tok_len = scan_bearer_tok(&s[tok_start..]);
                    if tok_len >= 12 {
                        let tok = &s[tok_start..tok_start + tok_len];
                        let looks_like_tok = tok.len() >= 20
                            || tok
                                .bytes()
                                .any(|b| b.is_ascii_digit() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'='));
                        if looks_like_tok && !tok.starts_with("__REDACTED_") {
                            let ph = self.register_secret(tok, "BEARER_TOKEN", true);
                            out.push_str(&s[i..tok_start]);
                            out.push_str(&ph);
                            i = tok_start + tok_len;
                            continue;
                        }
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_otp_and_scratch_secrets(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        let before_count = self.reusable_secrets.len();

        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }

            // 1. OTP URI query param: `?secret=BASE32`, `&secret=BASE32`, `%3Fsecret%3DBASE32`, `%26secret%3DBASE32`
            if let Some((prefix_len, secret_len)) = match_otp_uri_secret_at(s, i) {
                let secret = &s[i + prefix_len..i + prefix_len + secret_len];
                let ph = self.register_secret(secret, "OTP_SECRET", true);
                out.push_str(&s[i..i + prefix_len]);
                out.push_str(&ph);
                i += prefix_len + secret_len;
                continue;
            }

            // 2. `Your new secret key is: <BASE32>` / `secret key: <BASE32>` / `2FA secret: <BASE32>`
            if let Some((prefix_len, secret_len)) = match_otp_secret_label_at(s, i) {
                let secret = &s[i + prefix_len..i + prefix_len + secret_len];
                let ph = self.register_secret(secret, "OTP_SECRET", true);
                out.push_str(&s[i..i + prefix_len]);
                out.push_str(&ph);
                i += prefix_len + secret_len;
                continue;
            }

            // 3. `Your verification code is <6-8 digits>`
            if let Some((prefix_len, code_len)) = match_otp_verification_code_at(s, i) {
                let code = &s[i + prefix_len..i + prefix_len + code_len];
                let ph = self.register_secret(code, "OTP_CODE", false);
                out.push_str(&s[i..i + prefix_len]);
                out.push_str(&ph);
                i += prefix_len + code_len;
                continue;
            }

            push_next_char(s, &mut i, &mut out);
        }

        // 4. Multi-line `google-authenticator` emergency scratch codes / recovery codes block
        let mut line_out = String::with_capacity(out.len());
        let mut in_scratch_block = false;
        let mut cursor = 0usize;
        while cursor < out.len() {
            let line_end = match out[cursor..].find('\n') {
                Some(rel) => cursor + rel + 1,
                None => out.len(),
            };
            let full_line = &out[cursor..line_end];
            cursor = line_end;

            let (line_body, line_ending) = if let Some(stripped) = full_line.strip_suffix("\r\n") {
                (stripped, "\r\n")
            } else if let Some(stripped) = full_line.strip_suffix('\n') {
                (stripped, "\n")
            } else {
                (full_line, "")
            };

            let trimmed = line_body.trim();
            let lower = trimmed.to_ascii_lowercase();

            if in_scratch_block {
                if trimmed.is_empty() {
                    in_scratch_block = false;
                    line_out.push_str(full_line);
                    continue;
                }
                if !trimmed.contains("__REDACTED_") && looks_like_scratch_code(trimmed) {
                    let lead_len = line_body.len() - line_body.trim_start().len();
                    let trail_start = lead_len + trimmed.len();
                    let ph = self.register_secret(trimmed, "SCRATCH_CODE", true);
                    line_out.push_str(&line_body[..lead_len]);
                    line_out.push_str(&ph);
                    line_out.push_str(&line_body[trail_start..]);
                    line_out.push_str(line_ending);
                    continue;
                }
                in_scratch_block = false;
            }

            if (lower.contains("emergency scratch codes")
                || lower.contains("scratch codes are")
                || lower.contains("recovery codes are")
                || lower.contains("backup codes are"))
                && (trimmed.ends_with(':') || trimmed.ends_with('：'))
            {
                in_scratch_block = true;
            }
            line_out.push_str(full_line);
        }

        // Propagate any newly discovered reusable OTP/scratch secrets to bare occurrences elsewhere
        if self.reusable_secrets.len() > before_count {
            self.mask_reusable_known_secrets(&line_out)
        } else {
            line_out
        }
    }

    fn mask_known_api_keys(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if is_word_boundary_before(s, i) {
                if let Some(key_len) = match_known_api_key(&s[i..]) {
                    let end = i + key_len;
                    if is_word_boundary_after(s, end) {
                        let tok = &s[i..end];
                        let ph = self.register_secret(tok, "API_KEY", false);
                        out.push_str(&ph);
                        i = end;
                        continue;
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_env_assignments(&mut self, s: &str) -> String {
        const ENV_SUFFIXES: &[&str] = &[
            "SECRET_KEY",
            "ACCESS_TOKEN",
            "AUTH_TOKEN",
            "PRIVATE_KEY",
            "MYSQL_PWD",
            "PASSWORD",
            "API_KEY",
            "APIKEY",
            "DB_PASS",
            "PASSWD",
            "SECRET",
            "TOKEN",
        ];

        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if is_word_boundary_before(s, i) {
                let ident_len = s[i..]
                    .bytes()
                    .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
                    .count();
                if ident_len > 0 {
                    let ident_upper = s[i..i + ident_len].to_ascii_uppercase();
                    if ENV_SUFFIXES.iter().any(|suf| ident_upper.ends_with(suf)) {
                        let eq_pos = skip_horiz_ws(s, i + ident_len);
                        if eq_pos < s.len() && s.as_bytes()[eq_pos] == b'=' {
                            let val_start = skip_horiz_ws(s, eq_pos + 1);
                            if val_start < s.len() {
                                if let Some((inner_start, inner_end, after_q)) =
                                    scan_quoted_literal(s, val_start)
                                {
                                    let inner = &s[inner_start..inner_end];
                                    if inner.len() >= 4 && !inner.starts_with("__REDACTED_") {
                                        let ph = self.register_secret(inner, "ENV_SECRET", true);
                                        out.push_str(&s[i..inner_start]);
                                        out.push_str(&ph);
                                        out.push_str(&s[inner_end..after_q]);
                                        i = after_q;
                                        continue;
                                    }
                                } else {
                                    let val_len = scan_unquoted_cli_val(&s[val_start..]);
                                    if val_len >= 4 {
                                        let val = &s[val_start..val_start + val_len];
                                        if !val.starts_with("__REDACTED_") {
                                            let ph =
                                                self.register_secret(val, "ENV_SECRET", true);
                                            out.push_str(&s[i..val_start]);
                                            out.push_str(&ph);
                                            i = val_start + val_len;
                                            continue;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }

    fn mask_private_ipv4(&mut self, s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if let Some(tok_len) = redacted_token_len_at(s, i) {
                out.push_str(&s[i..i + tok_len]);
                i += tok_len;
                continue;
            }
            if let Some(ip_len) = match_rfc1918_ipv4_at(s, i) {
                let ip = &s[i..i + ip_len];
                let ph = self.register_secret(ip, "PRIVATE_IP", false);
                out.push_str(&ph);
                i += ip_len;
                continue;
            }
            push_next_char(s, &mut i, &mut out);
        }
        out
    }
}

// ============================================================================
// Pure scanning helpers
// ============================================================================

fn push_next_char(s: &str, i: &mut usize, out: &mut String) {
    if let Some(ch) = s[*i..].chars().next() {
        out.push(ch);
        *i += ch.len_utf8();
    } else {
        *i = s.len();
    }
}

fn prev_char(s: &str, pos: usize) -> Option<char> {
    s.get(..pos)?.chars().next_back()
}

fn next_char(s: &str, pos: usize) -> Option<char> {
    s.get(pos..)?.chars().next()
}

fn is_word_boundary_before(s: &str, pos: usize) -> bool {
    !prev_char(s, pos)
        .map(|c| c.is_ascii_alphanumeric() || c == '_')
        .unwrap_or(false)
}

fn is_word_boundary_after(s: &str, pos: usize) -> bool {
    !next_char(s, pos)
        .map(|c| c.is_ascii_alphanumeric() || c == '_')
        .unwrap_or(false)
}

fn skip_horiz_ws(s: &str, mut pos: usize) -> usize {
    let bytes = s.as_bytes();
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    pos
}

fn skip_any_ws(s: &str, mut pos: usize) -> usize {
    let bytes = s.as_bytes();
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t' | b'\r' | b'\n') {
        pos += 1;
    }
    pos
}

fn starts_with_ci(s: &str, pos: usize, kw_lower: &str) -> bool {
    let end = pos + kw_lower.len();
    if end > s.len() || !s.is_char_boundary(pos) || !s.is_char_boundary(end) {
        return false;
    }
    s[pos..end].eq_ignore_ascii_case(kw_lower)
}

fn starts_with_ci_word(s: &str, pos: usize, kw_lower: &str) -> bool {
    is_word_boundary_before(s, pos)
        && starts_with_ci(s, pos, kw_lower)
        && is_word_boundary_after(s, pos + kw_lower.len())
}

/// If `s[idx..]` starts with a `__REDACTED_<...>_<N>__` placeholder, returns its byte length.
fn redacted_token_len_at(s: &str, idx: usize) -> Option<usize> {
    let rest = s.get(idx..)?;
    if !rest.starts_with("__REDACTED_") {
        return None;
    }
    let after_prefix = "__REDACTED_".len();
    let tail = &rest[after_prefix..];
    let ident_len = tail
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
        .count();
    let ident = &tail[..ident_len];
    if let Some(close) = ident.find("__") {
        if close > 0 {
            return Some(after_prefix + close + 2);
        }
    }
    None
}

/// Scans `'...'` or `"..."` starting at `quote_pos`. Returns `(inner_start, inner_end, after_close_quote)`.
fn scan_quoted_literal(s: &str, quote_pos: usize) -> Option<(usize, usize, usize)> {
    let bytes = s.as_bytes();
    if quote_pos >= bytes.len() {
        return None;
    }
    let q = bytes[quote_pos];
    if q != b'\'' && q != b'"' {
        return None;
    }
    let inner_start = quote_pos + 1;
    let mut j = inner_start;
    while j < bytes.len() {
        let b = bytes[j];
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if b == b'\\' && j + 1 < bytes.len() && !matches!(bytes[j + 1], b'\n' | b'\r') {
            let next_len = s[j + 1..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            j += 1 + next_len;
            continue;
        }
        if b == q {
            // Handle doubled quote escaping (`''` / `""`) in SQL
            if j + 1 < bytes.len() && bytes[j + 1] == q {
                j += 2;
                continue;
            }
            return Some((inner_start, j, j + 1));
        }
        let ch_len = s[j..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        j += ch_len;
    }
    None
}

fn scan_unquoted_cli_val(slice: &str) -> usize {
    let mut len = 0usize;
    for (idx, ch) in slice.char_indices() {
        if ch.is_whitespace() || matches!(ch, ';' | '&' | '|' | '\'' | '"') {
            break;
        }
        len = idx + ch.len_utf8();
    }
    len
}

fn scan_bearer_tok(slice: &str) -> usize {
    slice
        .bytes()
        .take_while(|b| {
            b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
        })
        .count()
}

fn is_short_p_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'@' | b'#' | b'$' | b'%' | b'^' | b'&' | b'*' | b'(' | b')' | b'_' | b'+' | b'=' | b'-' | b'!'
        )
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn find_pem_private_key_end(s: &str, start: usize) -> Option<usize> {
    let prefix = "-----BEGIN ";
    let rest = &s[start + prefix.len()..];
    let line_end = rest.find('\n').unwrap_or(rest.len());
    let header_line = rest[..line_end].trim_end_matches('\r');
    let pk_marker = "PRIVATE KEY-----";
    if !header_line.ends_with(pk_marker) {
        return None;
    }
    let label = &header_line[..header_line.len() - pk_marker.len()];
    if !label
        .bytes()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ' || b == b'-')
    {
        return None;
    }
    let header_end = start + prefix.len() + header_line.len();
    let end_marker = format!("-----END {}PRIVATE KEY-----", label);
    let search_tail = &s[header_end..];
    let search_limit = floor_char_boundary(search_tail, 65_536);
    let limited = &search_tail[..search_limit];
    let end_rel = limited.find(&end_marker)?;
    let body = &limited[..end_rel];
    if body.contains("-----BEGIN ") {
        return None;
    }
    // Verify body only holds base64 / PEM header characters
    if !body.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'+' | b'/' | b'=' | b'\r' | b'\n' | b' ' | b'\t' | b':' | b'-' | b',')
    }) {
        return None;
    }
    Some(header_end + end_rel + end_marker.len())
}

/// Matches `scheme://[user]:pass@` starting right at `scheme_start == pos`.
/// Returns `(scheme_start, user_end_before_colon, pass_start, pass_end, at_pos)`.
fn match_url_cred_at(s: &str, pos: usize) -> Option<(usize, usize, usize, usize, usize)> {
    let first = s.as_bytes().get(pos)?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if pos > 0 {
        if let Some(p) = prev_char(s, pos) {
            if p.is_ascii_alphanumeric() || matches!(p, '+' | '.' | '-') {
                return None;
            }
        }
    }
    let mut j = pos + 1;
    let bytes = s.as_bytes();
    while j < bytes.len()
        && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'+' | b'.' | b'-'))
    {
        j += 1;
    }
    if !s[j..].starts_with("://") {
        return None;
    }
    let auth_start = j + 3;
    let mut auth_end = auth_start;
    for (rel, ch) in s[auth_start..].char_indices() {
        if ch.is_whitespace() || matches!(ch, '/' | '?' | '#' | '\'' | '"' | '`' | '<' | '>' | ';' | '|' | '&') {
            break;
        }
        auth_end = auth_start + rel + ch.len_utf8();
    }
    let authority = &s[auth_start..auth_end];
    let at_rel = authority.find('@')?;
    let userinfo = &authority[..at_rel];
    let colon_rel = userinfo.find(':')?;
    let pass_start = auth_start + colon_rel + 1;
    let pass_end = auth_start + at_rel;
    if pass_start >= pass_end {
        return None;
    }
    Some((pos, auth_start + colon_rel, pass_start, pass_end, auth_start + at_rel))
}

fn match_identified_by_secret(s: &str, pos: usize) -> Option<(usize, usize, usize)> {
    let mut cur = skip_any_ws(s, pos + "identified".len());
    if cur == pos + "identified".len() {
        return None;
    }
    // Optional `WITH <auth_plugin>`
    if starts_with_ci_word(s, cur, "with") {
        cur = skip_any_ws(s, cur + "with".len());
        let plug_len = s[cur..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'\'' || *b == b'"')
            .count();
        if plug_len == 0 {
            return None;
        }
        cur = skip_any_ws(s, cur + plug_len);
    }
    if !starts_with_ci_word(s, cur, "by") {
        return None;
    }
    cur = skip_any_ws(s, cur + "by".len());
    // Optional `PASSWORD` before quoted literal
    if starts_with_ci_word(s, cur, "password") {
        cur = skip_any_ws(s, cur + "password".len());
    }
    scan_quoted_literal(s, cur)
}

fn match_set_password_secret(s: &str, pos: usize) -> Option<(usize, usize, usize)> {
    let after_set = pos + "set".len();
    let kw_pos = skip_any_ws(s, after_set);
    if kw_pos == after_set || !starts_with_ci_word(s, kw_pos, "password") {
        return None;
    }
    let mut cur = kw_pos + "password".len();
    let limit = (cur + 256).min(s.len());
    let mut eq_pos = None;
    while cur < limit {
        let b = s.as_bytes()[cur];
        if b == b';' || b == b'\n' || b == b'\r' {
            break;
        }
        if b == b'\'' || b == b'"' {
            if let Some((_, _, after_q)) = scan_quoted_literal(s, cur) {
                cur = after_q;
                continue;
            }
            break;
        }
        if b == b'=' {
            eq_pos = Some(cur);
            break;
        }
        cur += s[cur..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
    }
    let eq = eq_pos?;
    let mut val_pos = skip_any_ws(s, eq + 1);
    // Support MySQL `= PASSWORD('secret')`
    if starts_with_ci_word(s, val_pos, "password") {
        let after_fn = skip_any_ws(s, val_pos + "password".len());
        if after_fn < s.len() && s.as_bytes()[after_fn] == b'(' {
            val_pos = skip_any_ws(s, after_fn + 1);
        }
    }
    scan_quoted_literal(s, val_pos)
}

fn match_oracle_user_pw_at(s: &str, pos: usize) -> Option<(usize, usize)> {
    let prev = prev_char(s, pos);
    let mut kw_len = 0usize;
    let mut is_cli_bin = false;
    for kw in ["connect", "conn"] {
        if starts_with_ci_word(s, pos, kw) {
            kw_len = kw.len();
            break;
        }
    }
    if kw_len == 0 {
        for bin in ["sqlplus", "disql"] {
            let ok_before_bin = prev
                .map(|c| !c.is_ascii_alphanumeric() && c != '_' || c == '/' || c == '\\')
                .unwrap_or(true);
            if ok_before_bin && starts_with_ci(s, pos, bin) {
                let mut end = pos + bin.len();
                if starts_with_ci(s, end, ".exe") {
                    end += 4;
                }
                if is_word_boundary_after(s, end) {
                    kw_len = end - pos;
                    is_cli_bin = true;
                    break;
                }
            }
        }
    }
    if kw_len == 0 {
        return None;
    }

    let mut cur = skip_horiz_ws(s, pos + kw_len);
    if cur == pos + kw_len {
        return None;
    }

    // Skip SQL*Plus / disql CLI options such as `-S`, `-L`, `-R 1`, `-M "HTML ..."`
    if is_cli_bin {
        for _ in 0..6 {
            if cur >= s.len() || s.as_bytes()[cur] != b'-' {
                break;
            }
            let flag_len = s[cur..]
                .bytes()
                .take_while(|b| !b.is_ascii_whitespace() && *b != b';')
                .count();
            if flag_len == 0 {
                break;
            }
            let flag = &s[cur..cur + flag_len];
            cur = skip_horiz_ws(s, cur + flag_len);
            if matches!(flag.to_ascii_lowercase().as_str(), "-m" | "-r" | "-c") && cur < s.len() {
                if let Some((_, _, after_q)) = scan_quoted_literal(s, cur) {
                    cur = skip_horiz_ws(s, after_q);
                } else {
                    let arg_len = s[cur..]
                        .bytes()
                        .take_while(|b| !b.is_ascii_whitespace() && *b != b';')
                        .count();
                    cur = skip_horiz_ws(s, cur + arg_len);
                }
            }
        }
    }

    if cur >= s.len() {
        return None;
    }

    let outer_quote = if matches!(s.as_bytes()[cur], b'\'' | b'"') {
        let q = s.as_bytes()[cur];
        // Could be `"user"/pw@db` or `"user/pw@db"` — distinguish by checking if `/` appears before closing quote
        if let Some((_, close_q, _)) = scan_quoted_literal(s, cur) {
            if s[cur + 1..close_q].contains('/') {
                cur += 1;
                Some(q)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    // Parse `<user>`
    if cur >= s.len() {
        return None;
    }
    if s.as_bytes()[cur] == b'"' && outer_quote != Some(b'"') {
        let (_, _, after_uq) = scan_quoted_literal(s, cur)?;
        cur = after_uq;
    } else {
        let user_start = cur;
        while cur < s.len() {
            let b = s.as_bytes()[cur];
            if b.is_ascii_whitespace()
                || matches!(b, b'/' | b'@' | b';' | b'\'' | b'"')
            {
                break;
            }
            cur += s[cur..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        }
        if cur == user_start {
            return None;
        }
    }

    // Must be `/`
    if cur >= s.len() || s.as_bytes()[cur] != b'/' {
        return None;
    }
    cur += 1;

    // Parse `<pw>`
    let (pw_start, pw_end, after_pw) = if cur < s.len() && s.as_bytes()[cur] == b'"' && outer_quote != Some(b'"') {
        scan_quoted_literal(s, cur)?
    } else {
        let p_start = cur;
        while cur < s.len() {
            let b = s.as_bytes()[cur];
            if b.is_ascii_whitespace()
                || matches!(b, b'@' | b'/' | b';' | b'\'' | b'"')
                || outer_quote == Some(b)
            {
                break;
            }
            cur += s[cur..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        }
        (p_start, cur, cur)
    };

    if pw_start >= pw_end || after_pw >= s.len() || s.as_bytes()[after_pw] != b'@' {
        return None;
    }
    let after_at = after_pw + 1;
    if after_at >= s.len()
        || s.as_bytes()[after_at].is_ascii_whitespace()
        || s.as_bytes()[after_at] == b';'
        || outer_quote == Some(s.as_bytes()[after_at])
    {
        return None;
    }

    Some((pw_start, pw_end))
}

fn find_redis_auth_password_span(line: &str) -> Option<(usize, usize)> {
    // 1. Check command at line start or after a prompt (`127.0.0.1:6379> `, `redis> `, `$ `, `# `)
    let mut candidates: Vec<(usize, bool)> = Vec::new();
    let trimmed_start = skip_horiz_ws(line, 0);
    if starts_with_ci_word(line, trimmed_start, "auth") {
        candidates.push((trimmed_start, true));
    }
    // After prompt marker `>` / `$` / `#`
    for marker in ['>', '$', '#'] {
        if let Some(mpos) = line.find(marker) {
            // Only treat as prompt if everything before marker looks like a short prompt without quotes
            if mpos <= 64 && !line[..mpos].contains(['\'', '"', ';']) {
                let after_prompt = skip_horiz_ws(line, mpos + marker.len_utf8());
                if starts_with_ci_word(line, after_prompt, "auth") {
                    candidates.push((after_prompt, true));
                }
            }
        }
    }
    // After `redis-cli` / `valkey-cli` or standalone uppercase `AUTH`
    for bin in ["redis-cli", "valkey-cli", "keydb-cli"] {
        if let Some(bpos) = line.to_ascii_lowercase().find(bin) {
            let mut scan = bpos + bin.len();
            while scan < line.len() {
                if starts_with_ci_word(line, scan, "auth") {
                    candidates.push((scan, true));
                    break;
                }
                scan += line[scan..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            }
        }
    }
    // Uppercase `AUTH ` anywhere at word boundary
    let mut scan = 0usize;
    while let Some(rel) = line[scan..].find("AUTH") {
        let p = scan + rel;
        if is_word_boundary_before(line, p) && is_word_boundary_after(line, p + 4) {
            candidates.push((p, false));
        }
        scan = p + 4;
    }

    for (auth_pos, at_cmd_start) in candidates {
        let was_upper = line[auth_pos..].starts_with("AUTH");
        let mut cur = skip_horiz_ws(line, auth_pos + 4);
        if cur == auth_pos + 4 {
            continue;
        }
        let mut toks: Vec<(usize, usize, bool)> = Vec::new();
        while cur < line.len() && toks.len() < 3 {
            let b = line.as_bytes()[cur];
            if matches!(b, b';' | b'|' | b'\r' | b'\n') {
                break;
            }
            if let Some((qs, qe, after_q)) = scan_quoted_literal(line, cur) {
                toks.push((qs, qe, true));
                cur = skip_horiz_ws(line, after_q);
            } else {
                let ts = cur;
                while cur < line.len() {
                    let cb = line.as_bytes()[cur];
                    if cb.is_ascii_whitespace() || matches!(cb, b';' | b'|' | b'\r' | b'\n') {
                        break;
                    }
                    cur += line[cur..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                }
                if cur > ts {
                    toks.push((ts, cur, false));
                }
                cur = skip_horiz_ws(line, cur);
            }
        }

        match toks.as_slice() {
            [(s1, e1, q1)] => {
                let v = &line[*s1..*e1];
                if !q1
                    && (!at_cmd_start || !was_upper)
                    && matches!(
                        v.to_ascii_lowercase().as_str(),
                        "failed" | "error" | "ok" | "timeout" | "required" | "denied" | "success"
                            | "invalid" | "mode" | "method" | "token" | "header"
                    )
                {
                    continue;
                }
                return Some((*s1, *e1));
            }
            [(u1, u2, uq), (p1, p2, _)] => {
                let u = &line[*u1..*u2];
                if !uq
                    && !was_upper
                    && matches!(
                        u.to_ascii_lowercase().as_str(),
                        "failed" | "error" | "method" | "mode"
                    )
                {
                    continue;
                }
                return Some((*p1, *p2));
            }
            _ => continue,
        }
    }
    None
}

fn match_known_api_key(slice: &str) -> Option<usize> {
    if slice.starts_with("sk-") {
        let n = slice[3..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        if n >= 20 {
            return Some(3 + n);
        }
    }
    if ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]
        .iter()
        .any(|p| slice.starts_with(p))
    {
        let n = slice[4..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric())
            .count();
        if n >= 24 {
            return Some(4 + n);
        }
    }
    if slice.starts_with("github_pat_") {
        let n = slice[11..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if n >= 24 {
            return Some(11 + n);
        }
    }
    if slice.starts_with("AKIA") {
        let n = slice[4..]
            .bytes()
            .take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            .count();
        if n == 16 {
            return Some(20);
        }
    }
    if ["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"]
        .iter()
        .any(|p| slice.starts_with(p))
    {
        let n = slice[5..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
            .count();
        if n >= 16 {
            return Some(5 + n);
        }
    }
    if slice.starts_with("AIza") {
        let n = slice[4..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        if n >= 35 {
            return Some(4 + n);
        }
    }
    None
}

fn parse_ipv4_octet(s: &str, pos: usize) -> Option<(u8, usize)> {
    let bytes = s.as_bytes();
    let mut len = 0usize;
    while pos + len < bytes.len() && bytes[pos + len].is_ascii_digit() && len < 4 {
        len += 1;
    }
    if len == 0 || len > 3 {
        return None;
    }
    let val: u16 = s[pos..pos + len].parse().ok()?;
    if val > 255 {
        return None;
    }
    Some((val as u8, pos + len))
}

fn match_rfc1918_ipv4_at(s: &str, pos: usize) -> Option<usize> {
    if !s.as_bytes().get(pos)?.is_ascii_digit() {
        return None;
    }
    if let Some(p) = prev_char(s, pos) {
        if p.is_ascii_alphanumeric() || p == '_' || p == '.' {
            return None;
        }
    }
    let (a, p1) = parse_ipv4_octet(s, pos)?;
    if s.as_bytes().get(p1) != Some(&b'.') {
        return None;
    }
    let (b, p2) = parse_ipv4_octet(s, p1 + 1)?;
    if s.as_bytes().get(p2) != Some(&b'.') {
        return None;
    }
    let (_c, p3) = parse_ipv4_octet(s, p2 + 1)?;
    if s.as_bytes().get(p3) != Some(&b'.') {
        return None;
    }
    let (_d, p4) = parse_ipv4_octet(s, p3 + 1)?;

    if let Some(nx) = next_char(s, p4) {
        if nx.is_ascii_alphanumeric() || nx == '_' || nx == '.' {
            return None;
        }
    }

    let is_rfc1918 = a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168);
    if is_rfc1918 {
        Some(p4 - pos)
    } else {
        None
    }
}

// ============================================================================
// Unit tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_disabled_sanitizer_is_noop() {
        let mut san = RequestSanitizer::new(false);
        let raw = "mysql -h 10.0.0.5 -u root -pSecret123";
        assert_eq!(san.mask(raw), raw);
        assert_eq!(san.restore(raw), raw);
        assert_eq!(san.mask_count(), 0);
        // Unresolved frontend or foreign placeholders are still detected when disabled
        assert!(san.has_unresolved_placeholder("mysql -p__REDACTED_PWD_1__"));
        assert!(!san.has_unresolved_placeholder(raw));
    }

    #[test]
    fn test_placeholder_prefix_and_consistency_within_request() {
        let mut san = RequestSanitizer::new(true);
        let m1 = san.mask("mysql -h 192.168.1.10 -u root -pMyPass123");
        assert!(m1.contains("__REDACTED_RT_"));
        assert!(!m1.contains("192.168.1.10"));
        assert!(!m1.contains("MyPass123"));

        // Same secret value across multiple calls produces identical placeholder
        let m2 = san.mask("connect 192.168.1.10 with MyPass123");
        assert_eq!(
            m1.split("__REDACTED_RT_PRIVATE_IP_").nth(1).and_then(|x| x.split("__").next()),
            m2.split("__REDACTED_RT_PRIVATE_IP_").nth(1).and_then(|x| x.split("__").next())
        );
        assert_eq!(san.restore(&m1), "mysql -h 192.168.1.10 -u root -pMyPass123");
        assert_eq!(san.restore(&m2), "connect 192.168.1.10 with MyPass123");
    }

    #[test]
    fn test_idempotence_and_frontend_token_preservation() {
        let mut san = RequestSanitizer::new(true);
        let raw = "mysql -h 10.20.30.40 -uroot -pSecret999 --token=\"tok_abc123\"";
        let once = san.mask(raw);
        let count_after_first = san.mask_count();
        let twice = san.mask(&once);
        assert_eq!(once, twice);
        assert_eq!(san.mask_count(), count_after_first);

        // Frontend placeholders must not be re-masked and must flag unresolved
        let with_fe = "curl -H 'Authorization: Bearer __REDACTED_BEARER_TOKEN_1__' http://10.0.0.2/api";
        let masked_fe = san.mask(with_fe);
        assert!(masked_fe.contains("__REDACTED_BEARER_TOKEN_1__"));
        assert!(!masked_fe.contains("10.0.0.2"));
        assert!(san.has_unresolved_placeholder(&masked_fe));
        let restored_fe = san.restore(&masked_fe);
        assert!(restored_fe.contains("10.0.0.2"));
        assert!(san.has_unresolved_placeholder(&restored_fe));
    }

    #[test]
    fn test_foreign_request_placeholder_cannot_be_restored() {
        let mut san1 = RequestSanitizer::new(true);
        let masked = san1.mask("ping 10.1.2.3");
        let san2 = RequestSanitizer::new(true);
        assert_eq!(san2.restore(&masked), masked);
        assert!(san2.has_unresolved_placeholder(&masked));
    }

    #[test]
    fn test_pem_cli_bearer_api_keys_env_and_private_ip_rules() {
        let mut san = RequestSanitizer::new(true);
        // Construct synthetic test fixtures dynamically so static secret scanners do not emit false positives.
        let pem_header = ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join("");
        let pem_footer = ["-----END ", "OPENSSH PRIVATE KEY-----"].join("");
        let pem_body = ["b3BlbnNzaC1rZXkt", "djEAAAAABG5vbmU="].join("");
        let pem = format!("{}\n{}\n{}", pem_header, pem_body, pem_footer);
        let fake_jwt = ["eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("");
        let fake_openai = ["sk-", "proj", "1234567890", "abcdefghij"].join("");
        let fake_ghp = ["ghp_", "1234567890", "1234567890", "123456"].join("");
        let fake_pat = ["github_pat_", "1234567890", "1234567890", "123456"].join("");
        let fake_aws = ["AKIA", "TEST", "000000", "FAKE01"].join("");
        let fake_slack = ["xoxb-", "123456789012-", "1234567890123"].join("");
        let fake_goog = ["AIza", "SyFakeTestKey0000", "000000000000000000"].join("");
        let input = format!(
            "{}\n--password \"space secret\" --api-key=mysecretkey123\n\
             Authorization: Bearer {}\n\
             OPENAI_API_KEY={}\n\
             GH_TOKEN={}\n\
             PAT={}\n\
             AWS={}\n\
             SLACK={}\n\
             GOOG={}\n\
             MY_SECRET=super_env_secret PWD=/home/root 172.16.0.9 172.32.0.1 8.8.8.8",
            pem, fake_jwt, fake_openai, fake_ghp, fake_pat, fake_aws, fake_slack, fake_goog
        );
        let masked = san.mask(&input);
        assert!(!masked.contains(&pem_body));
        assert!(!masked.contains("space secret"));
        assert!(!masked.contains("mysecretkey123"));
        assert!(!masked.contains(&fake_jwt));
        assert!(!masked.contains(&fake_openai));
        assert!(!masked.contains(&fake_ghp));
        assert!(!masked.contains(&fake_pat));
        assert!(!masked.contains(&fake_aws));
        assert!(!masked.contains(&fake_slack));
        assert!(!masked.contains(&fake_goog));
        assert!(!masked.contains("super_env_secret"));
        assert!(!masked.contains("172.16.0.9"));
        // Non-credential PWD path and public/non-RFC1918 IPs remain visible
        assert!(masked.contains("PWD=/home/root"));
        assert!(masked.contains("172.32.0.1"));
        assert!(masked.contains("8.8.8.8"));
        // Round-trip restore recovers exact original
        assert_eq!(san.restore(&masked), input);
    }

    #[test]
    fn test_repl_rules_and_round_trip() {
        let mut san = RequestSanitizer::new(true);
        let cases = [
            ("CREATE USER 'app'@'10.0.0.5' IDENTIFIED BY 'MySql!Pass99';", "MySql!Pass99"),
            ("ALTER USER app IDENTIFIED BY \"OraSecret#1\";", "OraSecret#1"),
            ("ALTER USER postgres WITH PASSWORD 'PgSecret!42';", "PgSecret!42"),
            ("SET PASSWORD FOR 'root'@'localhost' = 'NewRoot!123';", "NewRoot!123"),
            ("SET PASSWORD = PASSWORD('OldStyle!1');", "OldStyle!1"),
            ("AUTH redisPass123", "redisPass123"),
            ("127.0.0.1:6379> AUTH default aclSecret99", "aclSecret99"),
            ("CONNECT scott/Tiger!99@10.0.0.8:1521/orcl", "Tiger!99"),
            ("sqlplus -S sys/SysOrcl!1@//192.168.10.5:1521/pdb1 as sysdba", "SysOrcl!1"),
            ("mongosh mongodb://admin:MongoPw1@10.1.2.3:27017/admin", "MongoPw1"),
            ("mongosh mongodb+srv://atlasUser:SrvPass!2@cluster0.example.mongodb.net/app", "SrvPass!2"),
        ];
        for (raw, secret) in cases {
            let masked = san.mask(raw);
            assert!(!masked.contains(secret), "secret leaked in: {}", masked);
            assert!(masked.contains("__REDACTED_RT_"), "missing placeholder in: {}", masked);
            assert_eq!(san.mask(&masked), masked, "not idempotent for: {}", raw);
            assert_eq!(san.restore(&masked), raw, "round-trip failed for: {}", raw);
            assert!(!san.has_unresolved_placeholder(&san.restore(&masked)));
        }
    }

    #[test]
    fn test_ip_boundaries_and_utf8_safety() {
        let mut san = RequestSanitizer::new(true);
        let m1 = san.mask("主机 10.0.0.1 和 10.0.0.10 版本 v10.0.0.1 以及 1.192.168.1.1");
        assert!(!m1.contains(" 10.0.0.1 "));
        assert!(!m1.contains(" 10.0.0.10 "));
        assert!(m1.contains("v10.0.0.1"));
        assert!(m1.contains("1.192.168.1.1"));
        assert_eq!(
            san.restore(&m1),
            "主机 10.0.0.1 和 10.0.0.10 版本 v10.0.0.1 以及 1.192.168.1.1"
        );

        // Prose containing `auth` must not be corrupted
        let prose = "Client auth failed for user; auth error: invalid";
        assert_eq!(san.mask(prose), prose);

        // `mysql --password -h 10.0.0.2` must not treat `-h` as password
        let cli_flag = "mysql --password -h 10.0.0.2";
        let masked_cli = san.mask(cli_flag);
        assert!(masked_cli.contains(" -h "));
        assert!(!masked_cli.contains("10.0.0.2"));
        assert_eq!(san.restore(&masked_cli), cli_flag);
    }

    #[test]
    fn test_google_authenticator_otp_secrets_and_scratch_codes_masked() {
        let mut san = RequestSanitizer::new(true);
        let raw = "\
Warning: pasting the following URL into your browser exposes the OTP secret to Google:\n\
  https://www.google.com/chart?chs=200x200&chld=M|0&cht=qr&chl=otpauth://totp/root@ks%3Fsecret%3D72GS7QH5YAKVK5CYO3YHRYZNCU%26issuer%3Dks\n\
Your new secret key is: 72GS7QH5YAKVK5CYO3YHRYZNCU\n\
Your verification code is 482910\n\
Your emergency scratch codes are:\n\
  12345678\n\
  23456789\n\
  34567890\n\
  45678901\n\
  56789012\n\
Do you want me to update your \"/root/.google_authenticator\" file? (y/n)\n\
Also plain otpauth://totp/ops?secret=JBSWY3DPEHPK3PXP&issuer=Corp and normal number 87654321\n";

        let masked = san.mask(raw);
        assert!(!masked.contains("72GS7QH5YAKVK5CYO3YHRYZNCU"));
        assert!(!masked.contains("JBSWY3DPEHPK3PXP"));
        assert!(!masked.contains("482910"));
        assert!(!masked.contains("12345678"));
        assert!(!masked.contains("56789012"));
        // Normal numbers outside the scratch code block stay visible
        assert!(masked.contains("87654321"));
        assert!(masked.contains("__REDACTED_RT_OTP_SECRET_"));
        assert!(masked.contains("__REDACTED_RT_OTP_CODE_"));
        assert!(masked.contains("__REDACTED_RT_SCRATCH_CODE_"));
        // Idempotent and lossless round-trip
        assert_eq!(san.mask(&masked), masked);
        assert_eq!(san.restore(&masked), raw);
    }
}

fn is_base32_char(b: u8) -> bool {
    matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'2'..=b'7' | b'=')
}

fn match_otp_uri_secret_at(s: &str, i: usize) -> Option<(usize, usize)> {
    let rest = &s[i..];
    let bytes = rest.as_bytes();
    let delim_len = if bytes.starts_with(b"?") || bytes.starts_with(b"&") {
        1
    } else if bytes.len() >= 3
        && (bytes[..3].eq_ignore_ascii_case(b"%3f") || bytes[..3].eq_ignore_ascii_case(b"%26"))
    {
        3
    } else {
        return None;
    };

    let after_bytes = &bytes[delim_len..];
    let key_eq_len = if after_bytes.len() >= 7 && after_bytes[..7].eq_ignore_ascii_case(b"secret=") {
        7
    } else if after_bytes.len() >= 9 && after_bytes[..9].eq_ignore_ascii_case(b"secret%3d") {
        9
    } else {
        return None;
    };

    let val_start = delim_len + key_eq_len;
    let val_bytes = &bytes[val_start..];
    if val_bytes.starts_with(b"__REDACTED_") {
        return None;
    }
    let val_len = val_bytes
        .iter()
        .take_while(|&&b| is_base32_char(b))
        .count();
    if val_len >= 8 {
        Some((val_start, val_len))
    } else {
        None
    }
}

fn match_otp_secret_label_at(s: &str, i: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(s, i) {
        return None;
    }
    let rest = &s[i..];
    let prefixes = [
        "your new secret key is:",
        "new secret key is:",
        "secret key is:",
        "totp secret:",
        "2fa secret:",
    ];
    let mut matched_len = None;
    for p in prefixes {
        if rest.len() >= p.len() && rest.is_char_boundary(p.len()) && rest[..p.len()].eq_ignore_ascii_case(p) {
            matched_len = Some(p.len());
            break;
        }
    }
    let mut pos = matched_len?;
    while pos < rest.len() && matches!(rest.as_bytes()[pos], b' ' | b'\t') {
        pos += 1;
    }
    let val_slice = &rest[pos..];
    if val_slice.starts_with("__REDACTED_") {
        return None;
    }
    let val_len = val_slice
        .as_bytes()
        .iter()
        .take_while(|&&b| is_base32_char(b) || b == b'-')
        .count();
    let b32_count = val_slice.as_bytes()[..val_len]
        .iter()
        .filter(|&&b| is_base32_char(b) && b != b'=')
        .count();
    if b32_count >= 12 {
        Some((pos, val_len))
    } else {
        None
    }
}

fn match_otp_verification_code_at(s: &str, i: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(s, i) {
        return None;
    }
    let rest = &s[i..];
    let prefix = "your verification code is";
    if rest.len() <= prefix.len()
        || !rest.is_char_boundary(prefix.len())
        || !rest[..prefix.len()].eq_ignore_ascii_case(prefix)
    {
        return None;
    }
    let mut pos = prefix.len();
    let ws_start = pos;
    while pos < rest.len() && matches!(rest.as_bytes()[pos], b' ' | b'\t' | b':') {
        pos += 1;
    }
    if pos == ws_start {
        return None;
    }
    let digit_len = rest[pos..]
        .as_bytes()
        .iter()
        .take_while(|&&b| b.is_ascii_digit())
        .count();
    if (6..=8).contains(&digit_len) && is_word_boundary_after(s, i + pos + digit_len) {
        Some((pos, digit_len))
    } else {
        None
    }
}

fn looks_like_scratch_code(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    // Standard 8-digit (6..=12 digit) google-authenticator emergency scratch codes
    if (6..=12).contains(&bytes.len()) && bytes.iter().all(|b| b.is_ascii_digit()) {
        return true;
    }
    // Common recovery code format like `ABCD-EFGH` or `1234-5678` or `ABCD-EFGH-IJKL`
    if trimmed.contains('-') && (8..=24).contains(&bytes.len()) {
        let parts: Vec<&str> = trimmed.split('-').collect();
        if parts.len() >= 2
            && parts
                .iter()
                .all(|p| (3..=6).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return true;
        }
    }
    false
}
