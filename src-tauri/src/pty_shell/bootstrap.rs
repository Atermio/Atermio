//! Pure in-memory shell bootstrap & nested loader script builders (PowerShell, POSIX sh/bash, Zsh).
//! Zero dotfiles modified and zero OS/Tauri I/O dependencies.

use base64::Engine;

// ---------------------------------------------------------------------------
// 4. Shell Bootstrap Scripts (In-Memory Only, Zero Dotfiles Modified)
// ---------------------------------------------------------------------------

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn build_powershell_bootstrap(nonce: &str) -> String {
    // Runs silently in-memory inside the active PowerShell ConPTY session.
    // Removes PSReadLine redraw noise (Atermio provides its own input bar & ghost completion),
    // sets UTF-8 I/O, defines `__ait_c` (CommandStart) and `prompt` (emits one-shot `READY` on the
    // first idle prompt so zero stale `D` frame ever races the first command, then emits `D` after
    // every subsequent command with live CWD/Host/User).
    format!(
        "chcp 65001 >$null; \
Remove-Module PSReadLine -ErrorAction SilentlyContinue; \
$__ait_u8 = [System.Text.UTF8Encoding]::new($false); \
[Console]::InputEncoding = $__ait_u8; \
[Console]::OutputEncoding = $__ait_u8; \
$OutputEncoding = $__ait_u8; \
if (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) {{ $PSStyle.OutputRendering = 'Ansi' }}; \
function global:ll {{ Get-ChildItem -Force @args }}; \
function global:la {{ Get-ChildItem -Force @args }}; \
$global:__ait_tok = '{n}'; \
$global:__ait_booted = $false; \
$global:__ait_seq = 0; \
$global:__ait_dseq = 0; \
function global:__ait_b64([string]$s) {{ if ([string]::IsNullOrEmpty($s)) {{ return '' }}; return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($s)) }}; \
function global:__ait_c {{ $global:LASTEXITCODE = 0; $global:__ait_seq++; [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_C_' + $global:__ait_seq + '__')); [Console]::Out.Flush() }}; \
function global:prompt {{ $__ok = $?; $__ec = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) {{ [int]$global:LASTEXITCODE }} elseif (-not $__ok) {{ 1 }} else {{ 0 }}; $global:LASTEXITCODE = 0; try {{ [Console]::TreatControlCAsInput = $false; [Console]::Out.Write((([char]27) + '[?9001l')) }} catch {{}}; $__c = __ait_b64 ((Get-Location).Path); $__h = __ait_b64 ($env:COMPUTERNAME); $__u = __ait_b64 ($env:USERNAME); if (-not $global:__ait_booted) {{ $global:__ait_booted = $true; $__o = __ait_b64 'Windows PowerShell'; $__k = __ait_b64 ($PSVersionTable.PSVersion.ToString()); [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_READY_' + $__c + '|' + $__h + '|' + $__u + '|' + $__o + '|' + $__k + '|powershell__')); [Console]::Out.Flush(); return ' ' }}; if ($global:__ait_seq -le $global:__ait_dseq) {{ $global:__ait_seq = $global:__ait_dseq + 1 }}; $global:__ait_dseq = $global:__ait_seq; [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_D_' + $__ec + '|' + $__c + '|' + $__h + '|' + $__u + '|' + $global:__ait_dseq + '__')); [Console]::Out.Flush(); return ' ' }}\r",
        n = nonce
    )
}

/// Builds the core POSIX shell integration script (pure in-memory, zero dotfiles modified).
/// Always prioritizes `id -un` over `$USER` so non-login `su` accurately reports `root`.
/// Caches static per-shell metadata (`hostname`, `id -un`, OS, kernel) once at boot so every
/// command completion spawns only one `base64` call for `$PWD`.
pub(super) fn build_posix_hook_script(nonce: &str, load_profile: bool, load_bashrc: bool, include_zsh: bool) -> String {
    let mut rc = String::new();
    rc.push_str(&format!("rm -f /tmp/.ait_r_{}\n", nonce));
    if load_profile {
        rc.push_str("[ -r /etc/profile ]&&. /etc/profile 2>/dev/null\n");
    }
    if load_bashrc {
        rc.push_str("[ -r ~/.bashrc ]&&. ~/.bashrc 2>/dev/null\n");
    }
    rc.push_str("stty erase '^?' echoe echoke 2>/dev/null\n");
    let zsh_branch = if include_zsh {
        r#"elif [ -n "${ZSH_VERSION:-}" ];then
_ak=zsh;_ap="$PROMPT"
unsetopt PROMPT_SP PROMPT_CR 2>/dev/null
setopt NO_BEEP HIST_IGNORE_SPACE INTERACTIVE_COMMENTS 2>/dev/null
PROMPT=;RPROMPT=
eval 'preexec_functions=(__ait_c ${preexec_functions:#__ait_c});precmd_functions=(${precmd_functions:#__ait_emit_d} __ait_emit_d)'
"#
    } else {
        ""
    };
    let bash_pc_save = if include_zsh {
        r#"case "${PROMPT_COMMAND:-}" in *__ait_emit_d*);;*) _apc="${PROMPT_COMMAND:-}";;esac
"#
    } else {
        ""
    };
    let bash_pc_run = if include_zsh {
        r#"[ "$_ak" = bash ]&&[ "${_apc:-}" ]&&eval "$_apc" 2>/dev/null
"#
    } else {
        ""
    };
    let prompt_eval = if include_zsh {
        r#"if [ "$_ak" = zsh ];then [ "$PROMPT" ]&&{ _ap=$PROMPT;PROMPT=;};RPROMPT=;_at=$_ap;eval '_at=${(%)_ap}' 2>/dev/null
else [ "$PS1" ]&&{ case "${PS1% }" in *'#'|*'$'|*'>'|*'%'|*':'|*']') _ap=$PS1;;*) _ap="$PS1$_ap";;esac;PS1=;};_at=$_ap;[ $_ax = 1 ]&&eval '_at=${_ap@P}' 2>/dev/null;[ $_ak = sh ]&&case $_ap in *'"'*|*'\');;*) eval "_at=\"$_ap\"" 2>/dev/null;;esac;fi"#
    } else {
        r#"[ "$PS1" ]&&_ap=$PS1&&PS1=;_at=$_ap;[ $_ax = 1 ]&&eval '_at=${_ap@P}' 2>/dev/null;[ $_ak = sh ]&&case $_ap in *'"'*|*'\');;*) eval "_at=\"$_ap\"" 2>/dev/null;;esac"#
    };
    format!(
        r#"{rc}_ab=0;_as=0;_ad=0;_ax=0;__ait_c_next=1;_ak=sh;_ap=$PS1
_a6(){{ printf %s "$1"|base64|tr -d '\r\n';}}
_ah="$(_a6 "$( (hostname -s||hostname||echo $HOSTNAME)2>/dev/null)")|$(_a6 "$(id -un 2>/dev/null||printf '%s' "${{USER:-}}")")"
__ait_c(){{ _as=$((_as+1));printf '\n__AITM_{n}_C_%d__\n' $_as;}}
__ait_emit_d(){{
_ae=$?;_ai=0;{bpc_run}_ac=$(_a6 "$PWD")
{peval}
_am=;[ "$_at" != "${{_apl:-}}" ]&&{{ _apl=$_at;_am=$(_a6 "$_at");}}
if [ $_ab = 0 ];then _ab=1;_af="READY_$_ac|$_ah|$(_a6 "$( (. /etc/os-release&&echo "${{PRETTY_NAME:-$NAME}}")2>/dev/null||uname)")|$(_a6 "$(uname -r)")|$_ak|$_am"
else [ $_as -le $_ad ]&&_as=$((_ad+1));_ad=$_as;__ait_c_next=$((_ad+1));_af="D_$_ae|$_ac|||$_ad|$_am";fi
printf '\033\\\033[?7h\033(B\017\n__AITM_{n}_%s__\n' "$_af"
}}
if [ "${{BASH_VERSION:-}}" ];then
_ak=bash
HISTCONTROL=${{HISTCONTROL:+$HISTCONTROL:}}ignorespace
{bpc_save}unset PROMPT_COMMAND;PS1=;PS2=;PROMPT_COMMAND=__ait_emit_d
case $BASH_VERSION in
[5-9].*|[1-9]?.*|4.[4-9].*) _ax=1;shopt -s promptvars;PS0='\n__AITM_{n}_C_${{__ait_c_next}}__\n';;
*) set +T;_ai=0;trap 'case $BASH_COMMAND in __ait_*);;*) [ $_ai = 0 ]&&_ai=1&&__ait_c;;esac' DEBUG;;
esac
{zsh}else
PS1=;PS2=;__ait_emit_d
fi
"#,
        rc = rc,
        n = nonce,
        zsh = zsh_branch,
        bpc_save = bash_pc_save,
        bpc_run = bash_pc_run,
        peval = prompt_eval,
    )
}

#[cfg(test)]
#[allow(dead_code)]
pub(super) fn build_posix_bootstrap_line(nonce: &str, cols: u16, rows: u16) -> String {
    let script = build_posix_hook_script(nonce, false, false, true);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    // Leading space respects HISTCONTROL=ignorespace so the hook never pollutes shell history.
    // `printf '\033[2J\033[H'` wipes the echoed base64 bootstrap out of Windows ConPTY's Win32
    // screen buffer before `READY` so future ConPTY resize repaints never contain bootstrap lines.
    format!(
        " stty cols {} rows {} 2>/dev/null; printf '\\033[2J\\033[H'; eval \"$(printf '%s' '{}' | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\"\r",
        cols, rows, b64
    )
}

/// Chunked runtime POSIX bootstrap (each line <= 540 bytes) so shells with small interactive line
/// buffers (e.g. BusyBox `ash` editline ~1024-byte cap) never truncate the injected line mid-quote.
/// If `base64` is absent, `eval ""` finishes cleanly as a no-op and returns to the primary prompt.
pub(super) fn build_posix_bootstrap_chunks(nonce: &str, cols: u16, rows: u16) -> Vec<String> {
    let script = build_posix_hook_script(nonce, false, false, true);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    let mut lines = Vec::new();
    for (i, chunk) in b64.as_bytes().chunks(500).enumerate() {
        let s = std::str::from_utf8(chunk).unwrap_or("");
        if i == 0 {
            lines.push(format!(" unset _ahb; _ahb='{}'\r", s));
        } else {
            lines.push(format!(" _ahb=\"$_ahb\"'{}'\r", s));
        }
    }
    lines.push(format!(
        " stty cols {} rows {} echo 2>/dev/null; printf '\\033[2J\\033[H'; eval \"$(printf '%s' \"$_ahb\" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\"; unset _ahb\r",
        cols, rows
    ));
    lines
}

/// Builds a compact, ZERO-`$`, ZERO-`"` POSIX loader command carried at launch time inside
/// `su -c "..."`, `ssh -t host "..."`, `sudo sh -c "..."`, and `docker/kubectl exec -it ... sh -c "..."`.
/// Encodes `b64` ONCE (~2.3KB total, well under Linux `N_TTY_BUF_SIZE = 4096`) into a self-deleting
/// `0600` `/tmp/.ait_r_<nonce>` file (removed on line 1 of the hook script).
/// When `su -c` detaches `/dev/tty` (`setsid()` under util-linux CVE-2017-2616), automatically wraps
/// the inner bash in `script -q -c ... /dev/null` so the nested shell gets a real controlling TTY and
/// full POSIX job control (`Ctrl+C` interrupts only child commands instead of killing the `su` shell).
pub(super) fn build_nested_posix_loader_cmd(nonce: &str, cols: u16, rows: u16, load_profile: bool) -> String {
    let script = build_posix_hook_script(nonce, load_profile, true, false);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    format!(
        "stty cols {} rows {} erase '^?' 2>/dev/null;if (umask 077;printf %s {}|(base64 -d||base64 -D)>/tmp/.ait_r_{})2>/dev/null&&[ -s /tmp/.ait_r_{} ];then if command -v bash>/dev/null;then if ! (: </dev/tty)2>/dev/null&&command -v script>/dev/null;then exec script -q -c 'exec bash --rcfile /tmp/.ait_r_{} -i' /dev/null;else exec bash --rcfile /tmp/.ait_r_{} -i;fi;else ENV=/tmp/.ait_r_{} exec sh -i;fi;elif command -v bash>/dev/null;then exec bash -i;else exec sh -i;fi",
        cols, rows, b64, nonce, nonce, nonce, nonce, nonce
    )
}

/// Builds a ZERO-`$`, ZERO-`"` Zsh nested loader command used when the user explicitly requests `zsh`
/// (e.g. bare `zsh`, `zsh -l`, or `docker/podman/kubectl exec -it <container> zsh`).
/// Uses a self-deleting `0700` `ZDOTDIR=/tmp/.ait_z_<nonce>` containing `.zshrc` that immediately
/// removes the temp directory, unsets `ZDOTDIR`, sources `~/.zshrc`, and installs the Zsh `preexec`/`precmd` hook.
/// Falls back cleanly to `sh -i` (via POSIX `ENV`) if `zsh` is absent inside minimal containers.
pub(super) fn build_nested_zsh_loader_cmd(nonce: &str, cols: u16, rows: u16) -> String {
    let hook_body = build_posix_hook_script(nonce, false, false, true);
    let zsh_script = format!(
        "rm -rf \"/tmp/.ait_z_{n}\" 2>/dev/null\nunset ZDOTDIR\nif [ -n \"${{ZSH_VERSION:-}}\" ]; then [ -r \"$HOME/.zshrc\" ] && . \"$HOME/.zshrc\" 2>/dev/null; else [ -r /etc/profile ] && . /etc/profile 2>/dev/null; [ -r \"$HOME/.bashrc\" ] && . \"$HOME/.bashrc\" 2>/dev/null; fi\n{body}",
        n = nonce,
        body = hook_body
    );
    let b64 = base64::engine::general_purpose::STANDARD.encode(zsh_script.as_bytes());
    format!(
        "stty cols {} rows {} 2>/dev/null; if command -v base64 >/dev/null 2>&1 && (umask 077; printf %s {} | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > /tmp/.ait_r_{} 2>/dev/null); then if command -v zsh >/dev/null 2>&1 && (umask 077; mkdir -p /tmp/.ait_z_{} && mv /tmp/.ait_r_{} /tmp/.ait_z_{}/.zshrc 2>/dev/null); then ZDOTDIR=/tmp/.ait_z_{} exec zsh -i; else ENV=/tmp/.ait_r_{} exec sh -i; fi; elif command -v zsh >/dev/null 2>&1; then exec zsh -i; else exec sh -i; fi",
        cols, rows, b64, nonce, nonce, nonce, nonce, nonce, nonce
    )
}

