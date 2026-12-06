# AITerminal Multi-Shell Integration Matrix

This directory provides a live, zero-dotfile integration test harness that executes AITerminal's production shell hooks and wire-command framing directly against real shell binaries.

## What Is Verified

1. **Source Parity Guard**: Confirms `src-tauri/src/pty_shell/bootstrap.rs` and `src-tauri/src/pty_shell/command_builder.rs` retain all required hook, framing, UTF-8, and fallback tokens.
2. **Chunked Runtime Bootstrap**: Validates every bootstrap line stays `<= 540` bytes (safe for BusyBox `ash` editline limits) and passes `sh -n` / shell syntax validation.
3. **Nested Loader Invariants**: Validates both POSIX (`su`/`sudo`/`ssh`/`docker exec`) and Zsh nested loaders contain zero `$` and zero `"` characters, remain below Linux `N_TTY_BUF_SIZE` (4096 bytes), and pass shell syntax validation.
4. **Live Protocol Framing (`READY`, `C`, `D`)**: Verifies monotonic sequence IDs, base64 metadata decoding (`cwd`, `host`, `user`, `os`, `kernel`, `kind`), and exact exit-code propagation (`0`, `42`, `7`, `9`, `13`, `37`, PowerShell `$?` failure -> `1`).
5. **Multiline UTF-8/CJK Dot-Sourcing**: Verifies multiline scripts with multi-byte UTF-8 payloads execute in the active shell scope (persisting variables) and clean up temp files.
6. **Read-Only `$TMPDIR` In-Memory `eval` Fallback**: Forces an unwritable `$TMPDIR` (simulating hardened Kubernetes pods) and confirms seamless fallback to pure in-memory `eval` with variable persistence and exit-code propagation.
7. **POSIX `sh` `#` Comment Wire Wrapping**: Verifies inline `#` comments never swallow `; __ait_emit_d`.
8. **`base64`-Absent Graceful Degradation**: Verifies shells recover cleanly with exit code `0` when `base64` is absent from `PATH`.
9. **High-Throughput Burst Flood (`4MB+`)**: Emits over 4 MB of sustained output between `C` and `D` markers and confirms zero frame corruption and continued shell responsiveness.
10. **Non-POSIX (`tcsh`) & Nested Multiplexer (`tmux`)**: Verifies `tcsh` never hangs on POSIX hook probes and nested `tmux` panes preserve intact `READY`/`C`/`D` framing.
11. **Real Interactive POSIX PTY Framing** (Linux, macOS, and Docker): Spawns interactive `bash`, `zsh`, `dash`, and `busybox ash` on a real PTY via Python `pty` and verifies live `PS0`/`PROMPT_COMMAND`/`preexec`/`precmd` framing.

## Running Locally (No Docker Required)

```bash
npm run test:shells
```

- **Windows**: Tests Git `bash.exe`, Git `sh.exe`, Windows `powershell.exe`, and `pwsh.exe` (if installed). Never invokes `wsl`.
- **Linux / macOS**: Tests every installed shell among `bash`, `sh`, `dash`, `zsh`, `mksh`, `ksh`, `busybox ash`, and `pwsh`, plus live interactive POSIX PTY framing.

## Running the Full Docker Multi-Shell Matrix

Requires Docker Desktop or Docker Engine:

```bash
node tests/shell-matrix/run-docker-matrix.mjs
```

Add `--netem` to also run a `tc qdisc netem` high-latency simulation pass (requires `NET_ADMIN` capability):

```bash
node tests/shell-matrix/run-docker-matrix.mjs --netem
```
