<div align="center">

<img src="./public/icon.png" alt="Atermio Logo" width="112" height="112" />

# Atermio

### Beyond AI Sidebars — The AI-Native Operations Terminal

**Smart Block Stream · 26 Smart Tables · &lt;2ms Smart Completion · Bidirectional MCP · 10 Native Protocols**

<p><strong>English</strong> &nbsp;|&nbsp; <a href="./README.zh-CN.md">简体中文</a></p>

<p><a href="https://atermio.com"><img src="https://img.shields.io/badge/Website-atermio.com-0ea5e9?style=flat-square" alt="Official Website" height="24" /></a>&nbsp;<a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-10b981?style=flat-square" alt="Apache 2.0 License" height="24" /></a>&nbsp;<img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" height="24" />&nbsp;<img src="https://img.shields.io/badge/Rust-2024-EA4335?style=flat-square&logo=rust&logoColor=white" alt="Rust 2024" height="24" />&nbsp;<img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=0c1220" alt="React 19" height="24" />&nbsp;<img src="https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 6" height="24" />&nbsp;<img src="https://img.shields.io/badge/MCP-Server%20%2B%20Client-8b5cf6?style=flat-square" alt="Bidirectional MCP" height="24" />&nbsp;<img src="https://img.shields.io/badge/Platform-Win%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square" alt="Cross Platform" height="24" /></p>

<p>
  <a href="#-why-atermio">Why Atermio</a> •
  <a href="#-26-built-in-smart-interactive-tables">Smart Tables</a> •
  <a href="#-zero-latency-smart-completion--bidirectional-mcp">Completion &amp; MCP</a> •
  <a href="#-ai-in-the-loop-execution--safety-guard">AI &amp; Safety</a> •
  <a href="#-three-handcrafted-themes">Themes</a> •
  <a href="#-full-feature-matrix">Features</a> •
  <a href="#-quick-start">Quick Start</a> •
  <a href="https://atermio.com">Official Website</a>
</p>

<br />

<img src="./docs/media/atermio-promo.gif" alt="Atermio 9-Scene Product Showcase" width="100%" />

> 🎬 **Interactive 60fps Web Film & Official Site**: Watch the 9-chapter 60fps interactive showcase at [atermio.com/media/promo.html](https://atermio.com/media/promo.html), or visit the official website at [atermio.com](https://atermio.com).

</div>

---

## ✨ Why Atermio?

Most modern SSH clients bolt an AI chat box onto the sidebar as a detached "copilot" — leaving you to copy-paste commands back and forth, squint at misaligned CLI walls of text, and pray you didn't leak production secrets to an external LLM.

**Atermio reimagines the terminal from the inside out.** Built on a lightweight **Tauri v2 + Rust** native PTY engine, Atermio weaves AI directly into the primary command stream (**Smart Block Stream**), turns raw DevOps & NetOps output into **26 Smart Interactive Tables**, ships **`<2ms` 5-source Smart Completion & Auto-Correction**, and connects your live servers with any AI IDE via **Bidirectional MCP** — all 100% local-first and **Apache 2.0 open source**.

| Capability | Traditional SSH Client + AI Sidebar | **Atermio (AI-Native Terminal)** |
| :--- | :--- | :--- |
| **Input & Routing** | Ask sidebar → copy command → paste to terminal → copy error back | **Single prompt auto-routes CLI vs Natural Language** with live `CLI / ✨ AI` badge and instant `Alt+Enter` override |
| **Output Visualization** | Walls of wrapped plain text that are painful to scan or export | **26 Smart Interactive Tables** with alert bars, health pills, live filter, size-aware sorting, CSV/Markdown copy & row actions |
| **Smart Completion** | Basic remote Tab only; slow or nonexistent across hosts & switches | **`<2ms` 5-source Ghost Autocomplete** (Host/Shared History, Snippets, TLDR/Cheat Packs, Templates) + **`thefuck`-style Auto-Fix** |
| **MCP Ecosystem** | Isolated app; external AI IDEs cannot see or touch live SSH/Switches | **Bidirectional MCP**: Built-in **Security-Gated MCP Server (10 tools)** for Cursor/Claude/Cline + **Outbound `stdio`/HTTP MCP Client Pool** |
| **Production Safety** | Raw logs sent verbatim; accidental paste can break prod | **Local Privacy Masker** redacts keys/tokens/passwords/IPs before LLM calls + **3-tier Risk Guard** pauses `CRITICAL` commands |
| **Network Switches & Ops** | Linux-only; juggling 5+ apps for SFTP, RDP/VNC, serial, bastions & 2FA | **Native Switch Engine** (H3C/Huawei/Cisco/Ruijie) + **10 protocols** + synchronized SFTP + embedded RDP/VNC/SPICE + built-in X11 + 2FA |

---

## 📊 26 Built-in Smart Interactive Tables

Stop grepping through cramped monospace columns. In Smart Block Stream mode, Atermio automatically parses **26 high-frequency DevOps, Cloud-Native, Database, and Network Switch commands** into rich, interactive visual table cards — and remembers your Card vs Raw preference per command type:

- **Inline Alert Bars & Health Pills**: Instantly spot high-utilization disks (`89%` amber/red bars), `Exited (137)` containers, failed systemd units, or down switch ports.
- **Filter, Search & Size-Aware Sorting**: Toggle **All / Alerts**, search any row live, click any header to sort intelligently (`1.0T > 500G > 268M`), or click any cell to copy its cleaned value.
- **One-Click Row Operational Actions**: Launch contextual follow-up actions directly from each row — `Top Space` (`du`), `Logs`, `Shell`, `Inspect`, `Restart Service`, `Show Interface`, and more.
- **Context-Aware AI Diagnosis & Export**: Click **`✨ AI Inspect Disk`** / **`✨ AI Diagnose Issues`** right in the header to investigate anomalies immediately, copy as **Markdown** / **CSV**, or toggle **`>_ Raw Text`** anytime.

<div align="center">
  <img src="./docs/media/en/smart-table.png" alt="Atermio Smart Interactive Tables (English UI)" width="100%" />
</div>

<details>
<summary><strong>View all 26 supported Smart Interactive Table parsers</strong></summary>

| Domain | Supported Commands & Parsers |
| :--- | :--- |
| **Linux & Windows System (10)** | `df -h` (Disk Space) · `free -h` (Memory) · `ps aux` / `ps -ef` (Processes) · `ss` / `netstat` (Sockets) · `systemctl list-units` / `--failed` · `ip addr` · `lsblk` · `mount` · Windows Services · Windows Processes |
| **Docker & Kubernetes (8)** | `docker ps` · `docker images` · `docker stats` · `docker network ls` · `docker volume ls` · `kubectl get` · `kubectl top` · `helm list` |
| **Network Switches / NetOps (7)** | `display/show interface brief` · `vlan brief` · `mac-address` · `arp` · `ip routing-table` · `lldp neighbors` · `bgp/ospf neighbors` |
| **Databases (1)** | SQL ASCII Result Tables (`mysql`, `psql`, `sqlite3`, `clickhouse`) |

</details>

---

## ⚡ Zero-Latency Smart Completion & Bidirectional MCP

### 1. `<2ms` 5-Source Smart Completion & `thefuck`-Style Auto-Correction *(Zero LLM Tokens)*
- **5-Source Inline Ghost-Text (`→` to accept) & Fuzzy Dropdown**: Predicts commands in `<2ms` locally by blending **Per-Host History**, **Cross-Host Shared Linux/Switch History**, **Saved Snippets**, **Online/Local Command Packs (TLDR & Cheat.sh presets + custom URL/file import)**, and **Built-in DevOps/NetOps Templates** — with highlighted fuzzy token-prefix matches.
- **Inline Typo Detection & One-Click Error Auto-Correction**: Catches CLI typos inline as you type, and automatically suggests risk-classified 1-click fixes on non-zero exit codes or switch syntax errors (never silently executes destructive commands).
- **Native Shell `Tab` & Switch `?` Live Tree**: Combines native remote/local PTY `Tab` path completion with real-time H3C / Huawei / Cisco `?` command-tree probing and smart trailing-space insertion.

### 2. Bidirectional MCP Ecosystem (`Model Context Protocol` · JSON-RPC 2.0)
Atermio is both an **MCP Client** AND a **Security-Gated MCP Server**, turning your live SSH servers, network switches, and bastions into a programmable, audited AI workspace:

| Direction | Architecture | Capabilities |
| :--- | :--- | :--- |
| **📥 Inbound MCP Server** *(Built-in)* | Local HTTP / SSE server with Bearer token & approval gating | Exposes **10 audited tools** to **Claude Desktop, Cursor, Windsurf, Cline, Antigravity**, or any MCP client: `list_terminal_sessions`, `read_terminal_context`, `execute_session_command`, `get_terminal_state`, `start_interactive_command`, `write_session_stdin`, `interrupt_session`, `probe_switch_cli_help`, `search_ops_knowledge_base`, `read_ops_knowledge_doc` |
| **📤 Outbound MCP Client** *(Built-in)* | Persistent pooled **`stdio`** (`npx`/`uvx`/binaries) + **Streamable HTTP / SSE** client | Lets Atermio's own AI Agent discover and invoke external MCP tools (databases, GitHub/GitLab, Jira/Linear, cloud APIs, custom scripts) seamlessly during terminal diagnosis |

---

## 🤖 AI-in-the-Loop Execution & Safety Guard

### 1. Natural Language Direct to Shell · Structured 5-Column Review · Live SFTP Sync

Type plain English or Chinese directly at the prompt. Atermio activates relevant operational **Skills**, runs local **Privacy Masking (`privacy_masker`)**, auto-executes read-only safe commands, and outputs a **5-column Diagnostic Findings & Suggestions** card — while the synchronized **SFTP File Manager** tracks your terminal `cd` path automatically and the bottom **Telemetry Bar** streams live CPU, RAM, Disk, and Network throughput.

<div align="center">
  <img src="./docs/media/en/ai-execution.png" alt="Atermio AI Execution, Live Intent Badge & SFTP Sync (English UI)" width="100%" />
</div>

### 2. Human-in-the-Loop High-Risk Command Interception (`Critical Risk` Guard)

Whenever an AI plan includes destructive operations (`rm -rf`, `find ... -delete`), live service restarts (`systemctl restart nginx`), or firewall/network changes, `risk_guard` automatically flags the card as **`Critical Risk` / `Manual approval required (Unsafe)`** and halts execution. Engineers explicitly review the risk explanation and choose **Run Now (`Enter`)**, **Modify (`Ctrl+E`)**, or **Reject (`Esc`)**.

<div align="center">
  <img src="./docs/media/en/ai-risk-approval.png" alt="Atermio High-Risk Command Interception Card (English UI)" width="100%" />
</div>

---

## 🎨 Three Handcrafted Themes

Hot-switch themes anytime from the top `View (V)` menu — all screenshots below are real English-UI captures of the compiled desktop app showing the multi-group color-coded session tree, Smart Block Stream, and live host telemetry bar:

### 🌌 Midnight Navy *(Default)*
> Deep obsidian-navy canvas accented with electric sky & indigo highlights — engineered for low eye strain during late-night incident response.

<div align="center">
  <img src="./docs/media/en/theme-midnight.png" alt="Atermio Midnight Navy Theme (English UI)" width="100%" />
</div>

### 🌑 Standard Dark
> Clean neutral zinc charcoal dark theme tailored for distraction-free focus and harmony with modern IDEs.

<div align="center">
  <img src="./docs/media/en/theme-dark.png" alt="Atermio Standard Dark Theme (English UI)" width="100%" />
</div>

### ☀️ Standard Light
> Crisp high-contrast daylight theme designed for bright offices, projectors, and technical presentations.

<div align="center">
  <img src="./docs/media/en/theme-light.png" alt="Atermio Standard Light Theme (English UI)" width="100%" />
</div>

---

## 🚀 Full Feature Matrix

### 🧠 AI-Native Terminal Engine
- **Tri-Mode Terminal Seamless Switching**: Toggle instantly between **Agent Mode (Smart Block Stream)**, **Modern Terminal**, and **Native Terminal (xterm.js WebGL/Canvas)**. Interactive full-screen tools (`vim`, `htop`, `tmux`, `less`) automatically hand off to the native PTY canvas and return seamlessly on exit.
- **Fast Local Intent Classifier**: Zero-latency local heuristic classifier tuned for Linux, Huawei VRP, H3C Comware, Cisco IOS, abbreviated commands, AT/SCPI, and English/Chinese natural language — override anytime via `Alt+Enter`.
- **Multi-Step Agent Loop & 5-Column Review**: Configurable multi-step diagnosis loop, 3 approval levels (**Manual / Auto Safe / Auto All**), and adjustable context depth (**Compact 6K / Standard 14K / Enhanced 32K / Deep 80K / Custom**).
- **Skills, Local Knowledge Base (KB) & Bidirectional MCP**: Attach local runbooks/docs/CHM manuals for RAG retrieval, trigger specialized Ops Skills, and integrate bidirectionally via MCP Server & Client.
- **Local Privacy Masker**: Masks API keys, passwords, Bearer tokens, private keys, and sensitive private IPs locally before any prompt leaves your machine.

### 🌐 10 Native Protocols (Rust Backend)
| Protocol Stack | Capabilities |
| :--- | :--- |
| **SSH / Jump / Proxy** | Password, managed SSH keys, keyboard-interactive **2FA/TOTP auto-fill**, multi-hop **ProxyJump** with independent jump auth, **SOCKS5 & HTTP proxies**, post-connect remote commands, TOFU host-key policy |
| **SFTP / Legacy SCP / FTP** | Sidebar & fullscreen dual views, **auto-follow terminal `cd`**, drag-and-drop transfer queue, built-in syntax-highlighted code editor, **automatic Legacy SCP fallback** for legacy devices, native FTP |
| **Embedded RDP / VNC / SPICE** | Connect to Windows **RDP**, Linux **VNC** (UTF-8 bidirectional clipboard), and Proxmox/QEMU **SPICE** directly inside tabs with zero external viewers |
| **Telnet / Serial / Bluetooth SPP** | Legacy network Telnet plus physical USB-TTL and **Bluetooth SPP serial ports** with friendly device descriptions and full serial parameters |
| **Built-in X11 Server** | Native zero-dependency X11 Forwarding built right into the app — run remote Linux GUI apps without Xming or VcXsrv |

### 🔌 Network Switches & Enterprise Bastions
- **Native Switch CLI Engine**: Purpose-built for **H3C Comware, Huawei VRP, Cisco IOS, and Ruijie** — real-time `?` help probing, automatic `--More--` pagination, smart Tab spacing, 80-column wrapped command echo deduplication, and `replaykit` regression verification.
- **Bastion Integration**: **JumpServer** API asset discovery & 1-click ephemeral token launch (SSH/RDP/Telnet/SFTP), **DAS-Security (`[GateShell]`)** menu compatibility, and OS URL protocol handler takeover.

### 🔐 Security Vault, Cloud Sync & Power Productivity
- **2FA / TOTP Authenticator Vault**: QR code import, live 6-digit OTP generation, and one-click binding to SSH/bastion sessions.
- **Per-Session Audit Logs & Screen Recording**: Strictly isolated session logs with explicit `[AI PROMPT]` / `[AI PLAN]` / `[AI REVIEW]` prefixes, privacy toggle, and full session recording/replay.
- **Multi-Level Session Groups & Importer**: Nested draggable groups, instant global search, and multi-source migration from **Xshell, MobaXterm, SecureCRT, FinalShell, and OpenSSH Config**.
- **6-Backend Cloud Auto-Sync**: Encrypted synchronization across **WebDAV, Amazon S3, Aliyun OSS, Tencent COS, GitHub, and Gitee** with isolated per-provider configs and automatic scheduled sync.
- **Pro Desktop Ergonomics**: Quad split panes with multi-session broadcast input, built-in **`Ctrl+F` search**, pinned **`Alt+1~9` snippet toolbar**, live MobaXterm-style host telemetry bar, bilingual **English / Simplified Chinese** UI + AI prompts, and real **GitHub/Gitee release updater**.

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Enter` | Smart execute (auto-routes CLI command vs AI natural-language prompt) |
| `Alt + Enter` | Override route instantly (toggle CLI ↔ AI for current input) |
| `→` | Accept `<2ms` inline ghost-text autocomplete suggestion |
| `Tab` | Trigger native shell, file path, or switch keyword completion |
| `Ctrl + F` | Open built-in terminal search bar with live match highlighting |
| `Ctrl + C` | Copy selected text; send `SIGINT` interrupt when nothing is selected |
| `Ctrl + V` | Smart paste into terminal |
| `Ctrl + L` | Clear current terminal block stream |
| `Ctrl + E` | Edit pending AI-suggested command before approval |
| `Alt + 1 ~ 9` | Execute pinned quick snippet #1–#9 immediately |
| `Alt + Shift + 1 ~ 9` | Insert pinned quick snippet #1–#9 into input without executing |
| `↑` / `↓` | Navigate per-host isolated command history |

---

## 🛠️ Quick Start

### Option 1: Download Prebuilt Binaries *(Recommended)*
Grab the latest installer from **Releases** for **Windows** (`.exe` / `.msi`), **macOS** (`.dmg`), or **Linux** (`.AppImage` / `.deb`).

### Option 2: Build from Source

**Prerequisites:** Node.js `>= 20`, Rust `2024` Edition toolchain (`rustup` + `cargo`), and Tauri v2 platform dependencies (WebView2 + MSVC on Windows, Xcode CLT on macOS, WebKitGTK 4.1 on Linux).

```bash
# 1. Clone repository
git clone https://github.com/Atermio/Atermio.git
cd Atermio

# 2. Install frontend dependencies
npm install

# 3. Run desktop app in dev mode (Vite HMR + Rust backend)
npm run tauri dev
```

**Verification & Release Build:**
```bash
npm run build                                        # TypeScript check + Vite production bundle
npm run lint && npm test                             # Zero-warning ESLint + Vitest suite
cargo check --manifest-path src-tauri/Cargo.toml     # Rust backend type check
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm run tauri build                                  # Package native desktop installer
```

---

## 🔌 Supported AI Providers

Configure any cloud or local model in **`Settings (O) → AI Configuration`** (all keys stay encrypted locally):

| Provider | Example Models | Highlights |
| :--- | :--- | :--- |
| **DeepSeek** | `deepseek-chat` / `deepseek-reasoner` | High accuracy, low latency, exceptional cost efficiency |
| **OpenAI** | `gpt-4.1` / `gpt-4o` / `o3-mini` | Flagship general & systems reasoning |
| **Anthropic Claude** | `claude-sonnet-4` / `claude-3-7-sonnet` | Deep troubleshooting & script generation |
| **Google Gemini** | `gemini-2.5-pro` / `gemini-2.5-flash` | Massive context windows for long log audits |
| **Alibaba Qwen** | `qwen-plus` / `qwen-max` / `qwen-coder` | Strong bilingual DevOps & NetOps fluency |
| **Local LLMs (Ollama / vLLM / LM Studio)** | `qwen2.5-coder` / `deepseek-r1` | **100% air-gapped offline privacy** — zero data leaves your network |
| **Any OpenAI-Compatible API** | Custom Base URL + Model | Works with OneAPI, NewAPI, OpenRouter, or enterprise gateways |

---

## 🏗️ Architecture Overview

```text
Atermio/
├── src/                        # React 19 + TypeScript 6 + Tailwind CSS v4 frontend
│   ├── components/             # AgentStreamView, StructuredOutputCard (26 Smart Tables), FileManager, RDP/VNC/SPICE
│   ├── hooks/                  # Session liveliness monitor, split panes, shortcuts
│   └── utils/                  # Intent classifier, commandCorrector, ghostTemplates, PrivacyMasker, themes, i18n, sync
├── src-tauri/                  # Rust (Edition 2024) + Tauri v2 native backend
│   └── src/
│       ├── ai/                 # Multi-LLM client, structured review, risk engine, Skills & KB retrieval
│       ├── mcp.rs              # Bidirectional MCP (Persistent stdio/HTTP Client Pool + 10-tool Inbound MCP Server)
│       ├── switch_cli.rs       # H3C / Huawei / Cisco / Ruijie state machine & wrapped echo tracker
│       └── ...                 # Unified PTY, SSH/SFTP/SCP/FTP/Telnet/Serial/RDP/VNC/SPICE/X11, Vault, Updater
├── replaykit/                  # Standalone network switch terminal replay & regression harness
├── docs/                       # Official website (https://atermio.com) & bilingual media (media/ & media/en/)
├── DESIGN.md                   # Detailed architecture & design specification
└── LICENSE                     # Apache License 2.0
```

See [`DESIGN.md`](./DESIGN.md) for deep architectural documentation.

---

## 📄 License

**Atermio** is open-source software licensed under the **[Apache License 2.0](./LICENSE)**.

You are free to use, modify, distribute, and build upon Atermio for personal, educational, and commercial purposes, subject to the terms of the Apache License 2.0 (preserving license/copyright notices, stating changes, and without trademark rights).

---

## 🙏 Acknowledgements

Thanks to the [LINUX DO](https://linux.do/) community for technical exchange and support on network routing and local security practices.

---

<div align="center">

**If Atermio saves you from even one late-night outage, consider giving the repo a ⭐ Star!**

</div>
