//! Pure Smart REPL statement-echo stripping and Alt-Screen pager snapshot stitching helpers.
//! Zero OS or Tauri I/O dependencies.

use super::protocol::{
    classify_idle_cursor_line, is_repl_continuation_prompt, looks_like_loose_repl_prompt,
    IdleCursorKind,
};
use super::vt::{LogicalLine, VtGrid};

/// Outcome of waiting for a submitted REPL statement to settle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ReplSettle {
    /// The REPL returned to a primary prompt
    Complete,
    /// The REPL is waiting at a continuation prompt (`->`, `...`) for the rest of the statement
    Continuation,
    /// The REPL (outer launcher command) exited or the session closed
    Exited,
}

/// Removes the REPL's echo of the submitted statement (`mysql> SELECT 1;`, `    -> FROM t;`) from the
/// head of the statement output, comparing plain text so syntax-highlighted echoes still match.
pub(super) fn strip_statement_echo(
    lines: Vec<LogicalLine>,
    prompt: &str,
    statement: &str,
    primary: &str,
) -> Vec<LogicalLine> {
    let stmt_lines: Vec<&str> = statement
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    let prompt_trim = prompt.trim();
    let mut skip = 0usize;
    let mut s_idx = 0usize;
    while skip < lines.len() && s_idx < stmt_lines.len() {
        let plain = lines[skip].plain.trim_end();
        let s = stmt_lines[s_idx];
        if !plain.ends_with(s) {
            break;
        }
        let raw_prefix = &plain[..plain.len() - s.len()];
        let prefix = raw_prefix.trim();
        let prefix_ok = prefix.is_empty()
            || prefix == prompt_trim
            || (prefix.len() <= 48
                && (is_repl_continuation_prompt(raw_prefix, primary)
                    || is_repl_continuation_prompt(prefix, primary)
                    || classify_idle_cursor_line(prefix, "") == IdleCursorKind::ReplPrompt
                    || looks_like_loose_repl_prompt(prefix)));
        if !prefix_ok {
            break;
        }
        skip += 1;
        s_idx += 1;
    }
    let mut rest: Vec<LogicalLine> = lines.into_iter().skip(skip).collect();
    // A bare primary prompt echo (empty statement) or bare continuation prompt residue (`...`, `->`)
    // left after closing an indented Python/SQL block carries no user-facing output.
    while let Some(first) = rest.first() {
        let t = first.plain.trim();
        let is_bare_primary = !prompt_trim.is_empty() && t == prompt_trim;
        let is_bare_cont = !t.is_empty()
            && t.len() <= 8
            && is_repl_continuation_prompt(&first.plain, primary);
        if is_bare_primary || is_bare_cont {
            rest.remove(0);
        } else {
            break;
        }
    }
    rest
}

/// Rebuilds the pages a user actually viewed inside an Alt-Screen pager (`less` spawned by `psql`)
/// from the raw chunks: renders each chunk through an ephemeral grid, snapshots the screen whenever the
/// cursor rests on the pager status row, and stitches consecutive pages by their overlapping lines.
/// The result is explicitly partial: rows the user never paged to were never transmitted.
pub(super) fn merge_pager_snapshots(chunks: &[String], cols: usize, rows: usize) -> String {
    let mut vt = VtGrid::new(cols, rows);
    vt.ignore_alt_mode = true;
    let mut acc: Vec<String> = Vec::new();
    for chunk in chunks {
        vt.feed(chunk);
        if vt.cursor_row + 1 < vt.rows {
            continue;
        }
        let mut snap = vt.screen_lines_plain();
        // Drop the pager status / prompt row (`:`, `(END)`, `lines 1-23`)
        snap.pop();
        while snap.last().map_or(false, |l| l.trim().is_empty() || l.trim() == "~") {
            snap.pop();
        }
        if snap.is_empty() {
            continue;
        }
        if acc.is_empty() {
            acc = snap;
            continue;
        }
        // Largest k such that the tail of `acc` equals the head of `snap`
        let max_k = snap.len().min(acc.len()).min(400);
        let mut overlap = 0usize;
        for k in (1..=max_k).rev() {
            if acc[acc.len() - k..] == snap[..k] {
                overlap = k;
                break;
            }
        }
        if overlap == snap.len() {
            continue;
        }
        acc.extend(snap.into_iter().skip(overlap));
        if acc.len() > 20_000 {
            break;
        }
    }
    acc.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_line(text: &str, row: usize) -> LogicalLine {
        LogicalLine {
            start_abs_row: row,
            end_abs_row: row,
            plain: text.to_string(),
            colored: text.to_string(),
        }
    }

    #[test]
    fn strip_statement_echo_handles_multiline_sql_and_bare_prompts() {
        let lines = vec![
            mk_line("mysql> SELECT 1", 0),
            mk_line("    -> FROM dual;", 1),
            mk_line("mysql>", 2),
            mk_line("+---+", 3),
            mk_line("| 1 |", 4),
            mk_line("+---+", 5),
        ];
        let stripped = strip_statement_echo(lines, "mysql>", "SELECT 1\nFROM dual;", "mysql>");
        let plains: Vec<&str> = stripped.iter().map(|l| l.plain.as_str()).collect();
        assert_eq!(plains, vec!["+---+", "| 1 |", "+---+"]);
    }

    #[test]
    fn merge_pager_snapshots_stitches_overlapping_pages_without_duplicates() {
        // VtGrid clamps rows to >= 5: 4 visible content rows + 1 bottom pager status row
        let page1 = "\x1b[2J\x1b[1;1Hrow1\r\nrow2\r\nrow3\r\nrow4\r\n:";
        let page2 = "\x1b[2J\x1b[1;1Hrow3\r\nrow4\r\nrow5\r\nrow6\r\n(END)";
        let merged = merge_pager_snapshots(&[page1.to_string(), page2.to_string()], 40, 5);
        assert_eq!(merged, "row1\nrow2\nrow3\nrow4\nrow5\nrow6");
    }
}
