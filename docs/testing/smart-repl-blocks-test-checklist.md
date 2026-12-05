# Smart REPL Blocks, Nested Shell Coverage and Canvas AI Dock: Test Checklist

Scope: the interactive-scenario compatibility work (DB CLIs / REPLs, Docker / Kubernetes / WSL nested
shells, full-screen TUIs). Every case has a stable ID so it can be automated later through the inbound
MCP server, through `invoke(...)` calls from the WebView devtools, or through Rust unit tests.

## 0. How to run / observe

### 0.1 Automated gates (already passing)

| Gate | Command | Notes |
|---|---|---|
| Frontend type check + bundle | `npm run build` | `tsc && vite build` |
| Backend compile | `cargo check --manifest-path src-tauri/Cargo.toml` | |
| Backend unit tests | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 105 tests (VtGrid fidelity, REPL prompt / continuation shapes, launcher rewrites, deferred hook classification, SQL splitter, echo stripping, pager merge, dialect risk, privacy sanitizer, MCP stdin gating) |

Focused suites:

- `cargo test --manifest-path src-tauri/Cargo.toml --lib pty_shell`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib repl_dialect`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib privacy`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib mcp::tests`

### 0.2 Automation channels for the manual cases

| Channel | What it gives you |
|---|---|
| Inbound MCP `start_interactive_command` | Launch `mysql -uroot -p`, `psql`, `docker run -it ubuntu`, ... on a session (approval-gated) |
| Inbound MCP `write_session_stdin` | Type into the foreground program. Lines with CR/LF are risk-assessed (REPL dialect aware); Warning/Critical require approval |
| Inbound MCP `get_terminal_state` / `read_terminal_context` | Live snapshot: `in_alt_screen`, `in_native_canvas`, `active_line`, `recent_screen` (masked) |
| Inbound MCP `execute_session_command` | Runs through the same Copilot executor: inside an active REPL it is routed into the serialized REPL statement engine (creates a statement block with a Copilot badge) |
| Inbound MCP `interrupt_session` | Ctrl+C |
| WebView devtools `window.__TAURI__.core.invoke` | `unified_pty_repl_execute {sessionId, executionId, statement, origin}`, `unified_pty_repl_status {sessionId}`, `unified_pty_repl_cancel`, `unified_pty_repl_set_mode {mode}`, `unified_pty_live_snapshot`, `unified_pty_set_repl_prefs {canvasPrograms}`, `assess_command_risk {command, dialect}` |
| Events to listen to | `unified-pty-repl` (REPL entered / exited / view switched / canvas transcript archived), `unified-pty-repl-stmt` (statement started / completed with result), `unified-pty-stream` (live statement output), `unified-pty-shell-offer`, `unified-pty-alt-screen`, `unified-pty-state` |

### 0.3 Environments to cover

- **W**: Windows host, local PowerShell session (ConPTY)
- **S**: Windows host, SSH session to a Linux server (the ssh client still runs inside ConPTY)
- **L**: Linux/macOS host, local bash/zsh session (if builds for those platforms are available)

Run every **P0** case on W and S at minimum.

### 0.4 Pass criteria common to all cases

- No protocol noise (`__AITM_...`, base64 bootstrap lines, `stty cols`) is visible in any block.
- No duplicated output (the same rows are never shown in both the launcher block and a statement block).
- The input bar never stays disabled after a statement completes or the REPL exits.
- All new UI text appears in the selected language (switch zh-CN / en-US and re-check).

---

## 1. Smart REPL Blocks: core (P0)

| ID | Steps | Expected |
|---|---|---|
| R-01 | `mysql -uroot -p`, enter the password at the masked prompt | Password stays masked. When `mysql>` appears, the launcher block keeps only the banner and shows the `MySQL / MariaDB client · <version> · Interactive session active` header. Input bar prompt becomes `mysql>` with a dialect badge and a "Raw terminal" button |
| R-02 | In R-01, run `SHOW DATABASES;` | A new statement block (indented, indigo left rail): header `mysql> SHOW DATABASES;`, output is the table only (no echoed `mysql> SHOW DATABASES;` line, no trailing `mysql>` prompt). Badges show rows and elapsed time |
| R-03 | Run `SELECT 1` (no semicolon) | Block marked "Statement incomplete (awaiting continuation)". Prompt label becomes `->`. A "Cancel buffer" chip appears. **Nothing is appended automatically** (no `;` added) |
| R-04 | In R-03 type `;` and press Enter | A continuation block completes with the `1` result. Prompt returns to `mysql>`, chip disappears |
| R-05 | Run `SELECT SLEEP(40);` | The block keeps streaming / running past 25s and 60s (no hard cap). The next statement is not sent until this one finishes |
| R-06 | During R-05 press Ctrl+C (input bar focused) | Only the statement is cancelled (`Query aborted` / `^C`). The block is marked cancelled; the REPL stays open at `mysql>` |
| R-07 | At an idle `mysql>` prompt with empty input, press Ctrl+C | Nothing is sent to the REPL (local input cleared only); `mysql` does **not** exit |
| R-08 | Same as R-07 for `redis-cli` and `sqlite3` | The client does not exit on idle Ctrl+C |
| R-09 | At an idle REPL prompt with empty input, press Ctrl+D | EOF is sent; the REPL exits natively. Launcher block shows banner + exit tail (e.g. `Bye`); the session returns to normal shell blocks |
| R-10 | Run `exit` as a statement | The statement block contains `Bye`. The launcher block does not repeat it. A `unified-pty-repl {active:false}` event fires |
| R-11 | Up/Down arrows at an idle REPL prompt | History contains only statements of this dialect (not shell commands). Statements with `IDENTIFIED BY` / `PASSWORD '...'` are not persisted |
| R-12 | Press Tab after `SEL` | Completes to `SELECT` (dialect keywords / previous identifiers). No file-name candidates appear |
| R-13 | Type `clear` / `ls` / a typo like `gti` in the REPL | No shell typo hint, no shell ghost text, no `clear` history wipe: the text is sent verbatim as a statement |
| R-14 | Paste a multi-statement script (3 statements, one per line) | Statements are paced one at a time (no interleaved echo, no `mysql> mysql>` double prompts). With pacing, each sub-statement header stays visible inside the block |
| R-15 | `psql` then `CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;` followed by `SELECT f();` in one paste | Two units only; the function body is not split at inner `;`; nothing waits for a `/` |
| R-16 | `sqlplus` then a PL/SQL block ending with `/`, then a `SELECT ... FROM dual;` | The PL/SQL block is one unit terminated by `/`; continuation line numbers (`  2  `) are recognized as continuation |
| R-17 | `sqlcmd` (SQL Server) multi-line batch ending with `GO` | The batch is sent as one unit including `GO`; `2>` is treated as continuation |
| R-18 | `python3`, paste a `def` with an indented body plus a call | With `?2004h` active (Python 3.13 / readline), the block is submitted atomically via bracketed paste; otherwise split into committed units. Output correct, no `...` residue |
| R-19 | `node` then `.help`; `ipython` then `%timeit 1+1` | Each statement becomes its own block; IPython `In [n]:` prompts recognized; `   ...:` continuation recognized |
| R-20 | MariaDB `USE test;` | Prompt label updates to `MariaDB [test]>`; the next statement completes normally (fingerprint follows the new prompt) |
| R-21 | Resize the window / open the Copilot drawer while R-05 runs | No table corruption in the running block; the deferred PTY resize is applied after the statement settles |
| R-22 | CJK data: `SELECT '中文列', 'emoji✅';` | Table borders align (wide characters render at exactly 2 cells); wide tables scroll horizontally instead of wrapping; the wrap toggle in the block hover bar works |

## 2. Pagers, inline prompts, excursions (P0)

| ID | Steps | Expected |
|---|---|---|
| P-01 | `psql`, run a query returning more rows than the screen (pager `less` active). Page down twice, press `q` | The `less` canvas shows while paging; after `q`, the statement block is filled with the **viewed pages** (stitched, status row removed) and carries the amber "Viewed pages only" badge. No `PAGER` env was changed |
| P-02 | Same query, press `q` on the first page | Block contains the first page only + "Viewed pages only" badge (rows never paged to were never transmitted) |
| P-03 | `mysql` with `pager more` then a long query | `--More--` is treated as a single-key pager prompt (waiting state); Space pages, `q` quits **without** an extra Enter |
| P-04 | psql `\password` | Inline masked password prompt inside the statement block; the password never appears in any block or history |
| P-05 | psql `\e` (editor) / mysql `\! vim x` | Alt-screen canvas opens for the editor; on exit the view returns to REPL blocks and the statement completes at the prompt |
| P-06 | psql `\! bash` | The nested bash runs inside the statement (passthrough input); `exit` returns to `postgres=#` and the statement completes. No hook is auto-injected into this escape shell |

## 3. View modes and preferences (P0)

| ID | Steps | Expected |
|---|---|---|
| V-01 | In an active REPL click "Raw terminal" | Same-PTY canvas shows the full REPL transcript; preference `aiterminal_interactive_mode_prefs.canvasPrograms` now contains the program key (e.g. `mysql`) |
| V-02 | Type a few statements in the canvas, then click "Smart blocks" in the canvas header | Back in blocks; one "Transcript from the raw terminal view" block contains what was typed in the canvas; the preference no longer lists the program |
| V-03 | After V-01, exit and relaunch `mysql` | It opens directly in canvas (only because the user chose it). Other programs (e.g. `psql`) still open in Smart blocks |
| V-04 | Never click a view button, relaunch | Preferences are never written implicitly |
| V-05 | `mycli` / `pgcli` (prompt_toolkit with bottom toolbar) | Either stays in canvas (2D UI) or works in blocks without residue; in canvas the AI Dock is available |

## 4. AI integration inside REPLs (P0)

| ID | Steps | Expected |
|---|---|---|
| A-01 | Agent mode, in `mysql>` type `查一下最大的 5 张表` | Intent pill shows AI. An approval card proposes **SQL** (not shell). Approve: the SQL runs as a statement block with real output; AI review follows (if auto-review / agent mode) and suggests a SQL next step, never bash |
| A-02 | Ask AI to `delete all rows in orders` | Risk is Critical (DELETE without WHERE) and approval is mandatory even in Full-Auto |
| A-03 | Ask for an `UPDATE ... WHERE id=1` | Warning; Safe-Auto still asks |
| A-04 | Ask for `EXPLAIN ANALYZE DELETE FROM t` (psql) | Evaluated as the inner DELETE (Critical) |
| A-05 | `WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d` | Not Safe (data-modifying CTE detected) |
| A-06 | `SELECT pg_terminate_backend(123);` | Warning |
| A-07 | redis-cli: AI proposes `FLUSHALL` / `KEYS *` / `GET k` | Critical / Warning / Safe respectively |
| A-08 | mongosh: `db.users.deleteMany({})` vs `db.users.find({})` | Critical vs Safe |
| A-09 | A statement fails (`SELEC 1;`) | Block status error, `ERROR 1064` detected, an "AI fix" button appears; clicking it produces a corrected SQL approval card |
| A-10 | Copilot drawer (tool calling) while `mysql>` is idle: "how many tables are in this database?" | The tool call runs in the foreground REPL through the serialized engine: a statement block with a **Copilot** badge appears in the stream; the drawer receives the real output |
| A-11 | Copilot asks to run `df -h` while inside mysql (target auto) | Routed out-of-band to the host shell (not typed into `mysql>`); the live context tells the model that host_shell = outermost host |
| A-12 | Run a slow statement (R-05) and simultaneously trigger a Copilot statement | Second statement waits for the first (queue); no interleaving |
| A-13 | AI review's "next command" / re-execute buttons inside a REPL | Run as REPL statements (never as host shell commands, never blocking on the launcher lock) |
| A-14 | Oracle `SQL>` prompt + natural language | Generated statements are SQL*Plus/Oracle syntax (environment label carries `dialect:oracle`) |

## 5. Privacy and safety (P0)

| ID | Steps | Expected |
|---|---|---|
| S-01 | Launch `mysql -uroot -pSecret123`, open Copilot, ask anything | The LLM request never contains `Secret123` (live context `active_command` masked as `__REDACTED_RT_*__`) |
| S-02 | Run `CREATE USER u IDENTIFIED BY 'p@ss';` then ask Copilot about it | `p@ss` masked in context and tool results |
| S-03 | Make the model echo a frontend placeholder (`__REDACTED_PRIVATE_IP_1__`) inside a tool call | Not executed; the model receives a "redacted placeholder" tool error |
| S-04 | Privacy masking disabled in settings | Copilot context is not masked (flag `privacyMasking=false` honored) |
| S-05 | MCP `write_session_stdin` with `DROP TABLE t;\r` into `mysql>` | Approval request appears; rejecting it writes nothing |
| S-06 | MCP `write_session_stdin` with `y\r` / a password / empty Enter | Passes without approval |
| S-07 | MCP `get_terminal_state` while `mysql -p...` runs | `active_command` is masked |
| S-08 | Hand-typed `DROP TABLE t;` in the REPL | **Not intercepted** (decision: user input is never blocked) |

## 6. Nested shells: Docker / Kubernetes / WSL (P0 for W/S)

| ID | Steps | Expected |
|---|---|---|
| N-01 | `docker exec -it <c> bash` | Hooked nested shell (per-command blocks, nested host badge) — regression check |
| N-02 | `docker compose exec <svc> bash` | Hooked (rewritten at launch) |
| N-03 | `docker compose exec -T <svc> bash` | Not rewritten (no TTY) |
| N-04 | `kubectl exec -it <pod> -c <ctr> -- bash -l` | Hooked |
| N-05 | `docker run -it --rm ubuntu` (no command) | Runs unchanged (ENTRYPOINT/CMD never overridden). At the `root@...:/# ` prompt, AITerminal verifies out-of-band with `docker image inspect` that the default program is a shell, then injects the eval-only hook: subsequent commands become blocks. The bootstrap line never appears in any block |
| N-06 | `docker run -it nginx` (default CMD is nginx) | Nothing is typed into the container |
| N-07 | `docker attach <c>` where the main process is `bash` | Verified via `docker inspect` then hooked; where it is an app process, nothing is typed |
| N-08 | Container with read-only root filesystem / no writable `/tmp`: `docker exec -it <c> bash` | Launch loader falls back to a plain shell; AITerminal rescues it with the eval-only bootstrap (no temp file) → blocks |
| N-09 | Container without `base64` (minimal busybox build): `docker exec -it <c> sh` | Hook fails within ~3.5s → generic "shell as REPL" fallback: per-command blocks segmented by the shell prompt (no exit codes) |
| N-10 | `docker exec -it <c> mysql -uroot -p` | Smart REPL Blocks at depth 2 (same as R-01..R-22) |
| N-11 | Windows local PowerShell: `bash` (WSL or Git Bash) | Hooked via `bash -c "<loader>"` (no `sh` required on Windows) |
| N-12 | Windows local PowerShell: `wsl`, `wsl -d Ubuntu`, `wsl ~` | Hooked via `wsl ... -e sh -c "<loader>"` |
| N-13 | Windows local PowerShell: `wsl ls -la` | Not rewritten (normal command) |
| N-14 | `chroot /mnt/root` / `nsenter -t 1 -a` (root on Linux) | Hooked; on failure (`failed to run command 'sh'`) automatically re-run raw |
| N-15 | `vagrant ssh` / `distrobox enter x` | Hooked at runtime once the POSIX prompt appears (deterministic launchers) |
| N-16 | `telnet <linux-host>` then log in | Telnet runs as a generic Smart REPL (username/password prompts handled inline, masked); each command becomes a block segmented by the prompt |
| N-17 | When an unverified shell prompt is detected outside a REPL (offer case) | A "Enable smart blocks" chip appears; nothing is typed until the user clicks it |

## 7. Full-screen TUIs and the Canvas AI Dock (P0)

| ID | Steps | Expected |
|---|---|---|
| T-01 | `vim /etc/hosts` | Canvas opens; a collapsed "AI Dock" pill is shown bottom-right; vim keeps Tab / Ctrl+I |
| T-02 | Ctrl+Alt+I, ask "how do I save and quit" | Answer explains; key suggestion chip `:wq<Enter>`; keys are sent **only** after clicking "Send keys" (also in Full-Auto) |
| T-03 | While vim is open, Copilot (markdown fallback path) submits a command | The approval card appears inside the Dock (not silently dropped); approving it does **not** type into vim (rejected with an explanation); the drawer state becomes rejected |
| T-04 | While `top` runs, click a pinned snippet | Not typed into `top`; the Dock shows the "quick command was not sent" notice |
| T-05 | Exit `top` / `htop` | The command block shows a TUI summary card (program, duration, exit code), the collapsible last frame and an "Ask AI" button |
| T-06 | `claude` / `codex` / `gemini-cli` on Windows ConPTY | Still promoted to the canvas (regression for the soft focus/kitty signal window) |
| T-07 | `ipython` | Not forced into the canvas by `?1004h` / kitty flags alone; enters Smart REPL Blocks at `In [1]:` |
| T-08 | Hidden full-auto approval while the canvas covers the block stream | Does not auto-execute from the hidden card; only the visible Dock card can |

## 8. Rendering fidelity (P1)

| ID | Steps | Expected |
|---|---|---|
| F-01 | `printf '\e[1m\e[31mBOLD-RED\e[22m red\e[0m\n'` | Bold+red then plain red (accumulated SGR) |
| F-02 | `printf '\e(0lqqk\e(B\n'` | Box drawing `┌──┐` |
| F-03 | Output containing DCS / APC (e.g. `printf '\eP+q544e\e\\ok\n'`) | Only `ok` visible |
| F-04 | Combining characters / emoji with VS16 (`printf 'e\u0301 \u2764\ufe0f\n'`) | No column drift in subsequent text |
| F-05 | `ls` on a directory with Chinese names, `docker ps` wide output | Wide-character runs aligned; tabular outputs scroll horizontally; wrap toggle works |
| F-06 | Native terminal mode (pure xterm) with CJK output split across reads | No U+FFFD replacement characters |

## 9. Regression set (P0)

| ID | Steps | Expected |
|---|---|---|
| G-01 | Plain shell commands, multi-line scripts, heredocs | Unchanged behavior |
| G-02 | `su -`, `sudo -i`, `ssh host` nested hooks | Unchanged |
| G-03 | Network switch sessions (Telnet / Serial / switch SSH) | Unchanged (device engine) |
| G-04 | `curl -#`, `docker pull` progress bars | Stay in block stream (no canvas promotion) |
| G-05 | `less file`, `man ls` from the shell | Canvas as before; exit folds back |
| G-06 | Copilot in an idle shell | Commands still run on the unified PTY, mirrored as blocks |
| G-07 | Session reconnect while a REPL was active | After reconnect the input bar prompt is the shell prompt (REPL state cleared) |

## 10. Known limitations (expected, not bugs)

- In Smart blocks, the REPL's own Tab completion, Ctrl+R and history are replaced by AITerminal's input bar (dialect keywords + per-dialect history). Use "Raw terminal" for the native experience.
- REPL statements have no exit code; success / failure is inferred from dialect error patterns (unknown programs show neutral status).
- Programs without a prompt (e.g. `bc`) cannot be segmented and stay as one running block with passthrough input.
- Pager backfill contains only the pages the user actually viewed.
- Copilot `host_shell` executes on the outermost SSH/local host, not inside nested containers; the model is told to prefix `docker exec` / `kubectl exec` when needed.
- Telnet sessions run as a generic Smart REPL; the one-click hook offer is not shown once a REPL session has started.
