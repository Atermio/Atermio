<div align="center">

<img src="./public/icon.png" alt="Atermio Logo" width="112" height="112" />

# Atermio

### 不止于 AI 副驾驶 · 原生一体化的下一代 AI 智能运维终端

**智能块流 · 26 种智能表格 · &lt;2ms 智能补全 · 双向 MCP 生态 · 10 大原生协议**

<p><a href="./README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong></p>

<p><a href="https://atermio.com/?lang=zh"><img src="https://img.shields.io/badge/Website-atermio.com-0ea5e9?style=flat-square" alt="Official Website" height="24" /></a>&nbsp;<a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-10b981?style=flat-square" alt="Apache 2.0 License" height="24" /></a>&nbsp;<img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" height="24" />&nbsp;<img src="https://img.shields.io/badge/Rust-2024-EA4335?style=flat-square&logo=rust&logoColor=white" alt="Rust 2024" height="24" />&nbsp;<img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=0c1220" alt="React 19" height="24" />&nbsp;<img src="https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 6" height="24" />&nbsp;<img src="https://img.shields.io/badge/MCP-Server%20%2B%20Client-8b5cf6?style=flat-square" alt="Bidirectional MCP" height="24" />&nbsp;<img src="https://img.shields.io/badge/Platform-Win%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square" alt="Cross Platform" height="24" /></p>

<p>
  <a href="#-为什么选择-atermio">核心突破</a> •
  <a href="#-26-种内置智能交互表格">智能表格</a> •
  <a href="#-零延迟智能补全与双向-mcp-生态">补全与 MCP</a> •
  <a href="#-ai-原生执行与安全护栏实拍">AI 与安全</a> •
  <a href="#-三套内置高颜值主题">三套主题</a> •
  <a href="#-功能全景矩阵">功能全景</a> •
  <a href="#-快速开始">快速开始</a> •
  <a href="https://atermio.com/?lang=zh">官方网站</a>
</p>

<br />

<img src="./docs/media/atermio-promo-zh.gif" alt="Atermio 9 镜头产品宣传动画" width="100%" />

> 🎬 **高清 60fps 交互式动画 & 官方产品主页**：访问 [atermio.com/media/promo.html?lang=zh](https://atermio.com/media/promo.html?lang=zh) 在线观看 9 章节 60fps 交互宣传片，或访问官方网站 [atermio.com](https://atermio.com/?lang=zh) 体验完整中英双语产品主页。

</div>

---

## ✨ 为什么选择 Atermio？

市面上的大多数 SSH 客户端，只是把一个聊天窗口贴在侧边栏当“AI 副驾驶”——你依然要不停复制粘贴命令、在杂乱错位的命令行大段输出里肉眼翻找异常、还要担心敏感日志原文泄露给大模型。

**Atermio 从底层重构了终端交互范式**：基于轻量高性能的 **Tauri v2 + Rust** 原生 PTY 引擎，将 AI 直接编织进终端主命令流（**Smart Block Stream 智能块流**），内置 **26 种智能交互表格解析器**、**`<2ms` 五源智能补全与一键纠错**，以及完整的 **双向 MCP 协议生态**——完全本地优先，采用 **Apache 2.0 协议开源免费**。

| 对比维度 | 传统 SSH 终端 + AI 侧边栏副驾驶 | **Atermio（AI 原生一体化终端）** |
| :--- | :--- | :--- |
| **交互方式** | 聊天框问答 → 手动复制 → 粘贴到终端 → 复制报错再贴回 AI | **同一输入框自动识别 CLI 与自然语言**，实时点亮 `CLI 直执 / ✨ AI 解析`，`Alt+Enter` 一键覆写路由 |
| **结果可视化** | 密密麻麻的等宽纯文本，难定位异常、难排序筛选、难导出 | **26 种智能交互表格**：容量告警进度条、健康徽章、实时筛选、单位感知排序、Markdown/CSV 复制与行级快捷操作 |
| **智能补全与纠错** | 仅靠远端基础 Tab，跨主机/交换机无补全且报错只能重敲 | **`<2ms` 五源 Ghost 幽灵补全**（主机历史/共享历史/代码片段/TLDR 命令包/模板）+ **`thefuck` 式零 Token 一键纠错** |
| **MCP 生态联动** | 孤岛终端，外部 AI IDE 无法读写或操作你的生产会话 | **双向 MCP 架构**：内置 **10 工具安全鉴权 MCP 服务端**（直连 Cursor/Claude/Cline/Antigravity）+ **持久化 `stdio`/HTTP MCP 客户端池** |
| **生产安全** | 日志原文直发云端大模型，误粘贴高危指令即酿事故 | **本地 Privacy Masker 自动脱敏**（密钥/密码/Token/私网凭据）+ **三级风控引擎**（`CRITICAL` 高危强制拦截审批） |
| **网络交换机与全栈** | 仅适配 Linux Bash，且需同时打开 5+ 款工具 | **原生交换机引擎**（H3C/华为/思科/锐捷）+ **10 大协议** + SFTP 跟随目录 + 内嵌 RDP/VNC/SPICE + 内置 X11 + 2FA |

---

## 📊 26 种内置智能交互表格

告别在冗长杂乱的等宽字符输出中肉眼找告警。在智能块流模式下，Atermio 内置 **26 种高频运维、容器、Kubernetes、数据库与网络交换机解析器**，自动将命令行输出渲染为交互式可视化表格卡片，并按命令类型记住你的偏好（表格 / 原始文本一键切换）：

- **容量进度条 & 健康状态徽章**：磁盘高占用（如 `89%` 琥珀/红告警条）、异常退出容器（`Exited (137)`）、失败服务或 Down 端口一眼锁定。
- **实时检索、仅看异常 & 单位感知排序**：支持关键词即时过滤、「全部 / 仅异常」一键切换、点击表头按真实容量大小智能排序（`1.0T > 500G > 268M`），点击任意单元格即可复制纯值。
- **行级一键快捷操作**：无需手敲命令，每一行直接提供上下文操作按钮——如磁盘 **`▷ 查占用`**、容器 **`▷ 日志`** / **`>_ 进入`** / **`▷ 详情`**、服务重启、查看交换机接口详情等。
- **表头一键 AI 排查异常 & 一键导出**：发现异常指标直接点击表头 **`✨ AI 排查大文件`** / **`✨ AI 排查异常`** 交给 AI 深入定位；支持一键复制 **Markdown 表格** 或 **CSV**，随时切回 **`>_ 原始文本`**。

<div align="center">
  <img src="./docs/media/smart-table.png" alt="Atermio 智能交互表格实拍：df -h 与 docker ps -a" width="100%" />
</div>

<details>
<summary><strong>展开查看全部 26 种内置智能交互表格解析器</strong></summary>

| 运维领域 | 支持的命令与解析类型 |
| :--- | :--- |
| **Linux 与 Windows 系统（10 种）** | `df -h`（磁盘空间）· `free -h`（内存概览）· `ps aux` / `ps -ef`（进程列表）· `ss` / `netstat`（端口监听与连接）· `systemctl list-units` / `--failed` · `ip addr` · `lsblk` · `mount` · Windows 服务 · Windows 进程 |
| **Docker 与 Kubernetes（8 种）** | `docker ps` · `docker images` · `docker stats` · `docker network ls` · `docker volume ls` · `kubectl get` · `kubectl top` · `helm list` |
| **网络交换机 NetOps（7 种）** | `display/show interface brief` · `vlan brief` · `mac-address` · `arp` · `ip routing-table` · `lldp neighbors` · `bgp/ospf neighbors` |
| **数据库终端（1 种）** | SQL ASCII 表格结果（`mysql`、`psql`、`sqlite3`、`clickhouse`） |

</details>

---

## ⚡ 零延迟智能补全与双向 MCP 生态

### 1. `<2ms` 五源智能补全 & `thefuck` 式自动纠错 *（0 LLM Token 消耗）*
- **五源融合 Ghost 幽灵补全（`→` 一键采纳）与模糊下拉候选**：本地确定性引擎 `<2ms` 实时融合 **当前主机隔离历史**、**跨主机 Linux/交换机共享历史**、**用户代码片段库**、**在线/本地命令包（内置 TLDR / Cheat.sh 预设，支持自定义 URL 或本地文件导入）** 与 **内置 DevOps/NetOps 模板**，高亮标注模糊词首匹配片段。
- **实时行内拼写检测 & 报错一键纠错**：键入时即时标出拼写错误；当 Linux 或交换机命令返回非零退出码 / 语法错误时，自动弹出风险分级的一键修复建议，绝不静默执行破坏性指令。
- **原生 Shell `Tab` & 交换机 `?` 命令树联动**：兼容本地/远端 PTY 原生路径与子命令补全，并在 H3C / 华为 / 思科设备上实时探测 `?` 帮助树且 Tab 补全后自动追加空格。

### 2. 双向 MCP 协议生态（`Model Context Protocol` · JSON-RPC 2.0）
Atermio 同时内置 **出站 MCP 客户端池** 与 **安全鉴权入站 MCP 服务端**，彻底打通你当前的 SSH / 交换机 / 堡垒机终端会话与全球 AI IDE 生态：

| 方向 | 底层架构 | 核心能力 |
| :--- | :--- | :--- |
| **📥 内置入站 MCP 服务端** | 本地 HTTP / SSE 服务端 + Bearer 鉴权 + 高危审批护栏 | 向 **Claude Desktop、Cursor、Windsurf、Cline、Antigravity** 等任意外部 AI 客户端暴露 **10 个受控审计工具**：`list_terminal_sessions`、`read_terminal_context`、`execute_session_command`、`get_terminal_state`、`start_interactive_command`、`write_session_stdin`、`interrupt_session`、`probe_switch_cli_help`、`search_ops_knowledge_base`、`read_ops_knowledge_doc` |
| **📤 内置出站 MCP 客户端池** | 持久化 **`stdio` 进程池**（支持 `npx`/`uvx`/本地二进制）+ **Streamable HTTP / SSE** | 让 Atermio 自身 AI Agent 在排障过程中直接发现并调用外部 MCP 工具（数据库查询、GitHub/GitLab、Jira/Linear、云厂商 API、自定义脚本） |

---

## 🤖 AI 原生执行与安全护栏实拍

### 1. 自然语言直连终端 · 结构化 5 列复盘 · SFTP 实时跟随目录

在提示符下直接输入自然语言，Atermio 自动匹配运维 **Skills** 技能并启用本地 **`privacy_masker`** 脱敏，对只读安全命令自动免审批执行并输出 **5 列结构化诊断结论与建议**；底部实时输入栏键入新问题时即时亮起 **`✨ AI 解析`** 路由标签，左侧 **SFTP 文件管理器** 同步当前终端目录，底部状态栏实时流式呈现 CPU / 内存 / 磁盘 / 网络吞吐。

<div align="center">
  <img src="./docs/media/ai-execution.png" alt="Atermio AI 执行与 SFTP 联动实拍" width="100%" />
</div>

### 2. 高危命令强制拦截与人工审批护栏（Human-in-the-Loop）

当自然语言解析出永久删除（`-delete` / `rm -rf`）、重启核心线上服务（`systemctl restart nginx`）或修改安全策略等危险操作时，`risk_guard` 立即标红为 **`🔴 高风险` / `● 待手动审批（非安全命令）`** 并强制暂停，由工程师审阅风险说明后决定 **`✓ 立即执行 (Enter)`**、**`✎ 修改 (Ctrl+E)`** 或 **`× 拒绝 (Esc)`**。

<div align="center">
  <img src="./docs/media/ai-risk-approval.png" alt="Atermio 高危命令拦截审批实拍" width="100%" />
</div>

---

## 🎨 三套内置高颜值主题

通过顶部 `视图 (V)` 菜单实时热切换，以下均为真实构建版桌面端实拍（左侧同时呈现多级色彩分组的多协议资产会话树）：

### 🌌 午夜深蓝 · Midnight Navy（默认）
> 深邃海军蓝基底搭配天青与靛蓝高光，专为夜间机房值守与多卡片层次区分打造，长时间盯屏低疲劳。

<div align="center">
  <img src="./docs/media/theme-midnight.png" alt="Atermio 午夜深蓝主题" width="100%" />
</div>

### 🌑 标准暗色 · Standard Dark
> 经典中性炭黑灰（Zinc）极简专业暗色体系，减少色相干扰，贴合主流 IDE 审美。

<div align="center">
  <img src="./docs/media/theme-dark.png" alt="Atermio 标准暗色主题" width="100%" />
</div>

### ☀️ 标准亮色 · Standard Light
> 通透明亮的现代日间浅色模式，高对比度语法高亮与清晰层次，适合强光办公与大屏演示。

<div align="center">
  <img src="./docs/media/theme-light.png" alt="Atermio 标准亮色主题" width="100%" />
</div>

---

## 🚀 功能全景矩阵

### 🧠 AI 原生智能终端引擎
- **三态视图无缝切换**：**智能模式（Smart Block Stream）**、**现代终端** 与 **原生终端（xterm.js WebGL/Canvas）** 一键切换；遇到 `vim`、`htop`、`tmux`、`less` 等交互程序自动切入原生画布，退出后无感返回块流。
- **高精度本地意图分类器**：兼容 Linux、华为 VRP、H3C Comware、思科 IOS、缩写命令、AT/SCPI 与中英文自然语言，零延迟分流 CLI 直执与 AI 规划，`Alt+Enter` 随时一键覆写。
- **多步 Agent 闭环与 5 列复盘**：支持单步与多步自主诊断、三级审批模式（**手动 / 安全免审批 / 全免审批**）以及五档可调终端上下文窗口（**精简 6K / 标准 14K / 增强 32K / 深度 80K / 自定义**）。
- **Skills 技能 + 本地知识库（KB）+ 双向 MCP 生态**：支持挂载本地运维文档/手册/CHM 知识库检索、自动激活 Skills，支持入站 10 工具 MCP 服务端与出站 MCP 客户端池。
- **本地 Privacy Masker 隐私脱敏**：在发往外部大模型前本地自动打码 API Key、密码、Token、私钥与私网敏感凭据。

### 🌐 10 大运维协议全覆盖（Rust 原生驱动）
| 协议类别 | 核心特性 |
| :--- | :--- |
| **SSH / 跳板 / 代理** | 密码、私钥管理、Keyboard-Interactive **2FA/TOTP 自动填充**、**ProxyJump 多级跳板**、**SOCKS5 / HTTP 代理**、连接后自动远程命令、TOFU 主机密钥信任策略 |
| **SFTP / Legacy SCP / FTP** | 侧栏与全屏双视图、**跟随终端 `cd` 自动切换目录**、拖拽传输队列、内置语法高亮在线编辑器、老旧主机**自动回退 Legacy SCP**、原生 FTP |
| **内嵌图形桌面（RDP / VNC / SPICE）** | 直接在标签页内嵌连接 Windows **RDP**、Linux **VNC**（UTF-8 双向剪切板同步）与 Proxmox/QEMU **SPICE**，零外部客户端依赖 |
| **Telnet / 串口 / 蓝牙串口** | 支持老旧网络设备 Telnet 以及物理 USB-TTL 与**蓝牙 SPP 串口**自动探测识别（含友好设备描述与完整串口参数） |
| **内置 X11 Forwarding 服务** | 应用内置原生 X11 Server，无需安装 Xming / VcXsrv 即可直接转发远程 Linux 图形窗口 |

### 🔌 网络交换机与堡垒机深度引擎
- **数通设备原生适配**：深度支持 **H3C Comware、华为 VRP、思科 IOS、锐捷**，`?` 实时命令树探测、`Tab` 智能补空格、自动 `--More--` 分页、80 列自动折行回显去重，并配备独立 `replaykit` 回归测试框架。
- **企业堡垒机无缝接入**：支持 **JumpServer** 资产列表自动拉取（精准识别 SSH / RDP / Telnet）、一次性令牌一键直连、网页协议唤起接管（含 SSH 与 SFTP），以及**安恒堡垒机 `[GateShell]`** 深度适配。

### 🔐 安全保险库、多端云同步与效率体验
- **2FA / TOTP 身份验证器保险库**：支持二维码识别导入与动态 6 位验证码自动填充。
- **会话隔离审计日志与录屏回放**：按会话严格隔离落盘，AI 记录带 `[AI PROMPT]` / `[AI PLAN]` / `[AI REVIEW]` 前缀，支持全程录屏回放。
- **多级会话分组与多源导入**：无限层级拖拽分组、即时搜索，支持导入 **Xshell、MobaXterm、SecureCRT、FinalShell、OpenSSH Config** 配置。
- **六大后端加密自动云同步**：原生支持 **WebDAV、Amazon S3、阿里云 OSS、腾讯云 COS、GitHub、Gitee**，配置严格隔离，支持定时自动同步。
- **极致桌面效率**：四分屏与多端协同广播输入、内置 **`Ctrl+F` 终端查找**、顶部 **Pin 快捷命令栏（`Alt+1~9`）**、底部 MobaXterm 风格实时主机遥测栏、完整**中英双语（`en-US` / `zh-CN`）** 与 **GitHub / Gitee 真实版本更新检查**。

---

## ⌨️ 常用快捷键

| 快捷键 | 功能说明 |
| :--- | :--- |
| `Enter` | 智能执行当前输入（自动区分 CLI 命令与自然语言 AI 意图） |
| `Alt + Enter` | 强制覆写当前输入路由（CLI ↔ AI 瞬时切换） |
| `→` | 一键采纳 `<2ms` 五源幽灵补全建议 |
| `Tab` | 触发原生命令、路径与交换机关键字补全 |
| `Ctrl + F` | 打开内置终端查找栏并高亮匹配结果 |
| `Ctrl + C` | 有选区时复制文本；无选区时发送 `SIGINT` 中断信号 |
| `Ctrl + V` | 智能粘贴剪贴板内容到终端 |
| `Ctrl + L` | 清空当前终端块流显示 |
| `Ctrl + E` | 编辑待审批的 AI 建议命令 |
| `Alt + 1 ~ 9` | 立即执行顶部 Pin 工具栏第 1～9 条快捷命令 |
| `Alt + Shift + 1 ~ 9` | 将第 1～9 条 Pin 快捷命令插入输入框（不自动回车） |
| `↑` / `↓` | 翻阅按主机隔离保存的历史命令 |

---

## 🛠️ 快速开始

### 方式一：直接下载安装包（推荐）
前往 **Releases** 页面下载对应平台的预编译安装包（Windows `.exe`/`.msi`、macOS `.dmg`、Linux `.AppImage`/`.deb`），开箱即用。

### 方式二：从源码本地构建

**环境要求：** Node.js `>= 20`、Rust `2024` Edition 工具链（`rustup` + `cargo`），以及 Tauri v2 对应平台桌面依赖。

```bash
# 1. 克隆仓库
git clone https://github.com/Atermio/Atermio.git
cd Atermio

# 2. 安装前端依赖
npm install

# 3. 启动桌面端开发模式（热重载 + Rust 后端）
npm run tauri dev
```

**构建与校验：**
```bash
npm run build                                        # TypeScript 类型检查 + Vite 生产构建
npm run lint && npm test                             # 零警告 ESLint + 单元测试
cargo check --manifest-path src-tauri/Cargo.toml     # Rust 后端编译校验
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm run tauri build                                  # 打包原生桌面发行版安装包
```

---

## 🔌 支持的 AI 大模型接入

在应用内 **`设置 (O) → AI 配置`** 中填入任意大模型 API Key 或本地服务地址即可启用（密钥仅本地加密存储）：

| 模型提供商 | 推荐模型示例 | 亮点 |
| :--- | :--- | :--- |
| **DeepSeek** | `deepseek-chat` / `deepseek-reasoner` | 性价比极高，中文运维诊断与命令规划表现卓越 |
| **通义千问（Qwen）** | `qwen-plus` / `qwen-max` / `qwen-coder` | 国内直连低延迟，中英文运维与数通命令流畅 |
| **OpenAI** | `gpt-4.1` / `gpt-4o` / `o3-mini` | 全球旗舰综合推理能力 |
| **Anthropic Claude** | `claude-sonnet-4` / `claude-3-7-sonnet` | 复杂排障分析与脚本重构表现出色 |
| **Google Gemini** | `gemini-2.5-pro` / `gemini-2.5-flash` | 超长上下文日志排查利器 |
| **本地私有部署（Ollama / vLLM / LM Studio）** | `qwen2.5-coder` / `deepseek-r1` | **纯内网零数据出域**，满足政企/金融涉密要求 |
| **任意 OpenAI 兼容网关** | 自定义 Base URL + Model | 兼容 OneAPI、NewAPI、硅基流动、火山引擎与企业自建网关 |

---

## 🏗️ 技术架构概览

```text
Atermio/
├── src/                        # React 19 + TypeScript 6 + Tailwind CSS v4 前端
│   ├── components/             # AgentStreamView、StructuredOutputCard（26 种智能表格）、FileManager、RDP/VNC/SPICE
│   ├── hooks/                  # 会话保活监控、分屏与快捷键钩子
│   └── utils/                  # 意图分类器、commandCorrector、ghostTemplates、PrivacyMasker、主题、i18n、云同步
├── src-tauri/                  # Rust (Edition 2024) + Tauri v2 原生后端引擎
│   └── src/
│       ├── ai/                 # 多模型客户端、结构化复盘、风险识别引擎、Skills 与 KB 检索
│       ├── mcp.rs              # 双向 MCP 引擎（持久化 stdio/HTTP 客户端池 + 10 工具入站安全 MCP 服务端）
│       ├── switch_cli.rs       # H3C / 华为 / 思科 / 锐捷 网络设备专用解析与折行回显状态机
│       └── ...                 # 统一 PTY、SSH/SFTP/SCP/FTP/Telnet/Serial/RDP/VNC/SPICE/X11、Vault、更新器
├── replaykit/                  # 独立网络设备终端回放与回归测试框架
├── docs/                       # 官方产品网站（https://atermio.com）与双语宣传动图/实拍图（media/ 与 media/en/）
├── DESIGN.md                   # 系统架构与详细设计文档
└── LICENSE                     # Apache 2.0 开源许可证
```

更多架构细节请参阅 [`DESIGN.md`](./DESIGN.md)。

---

## 📄 开源协议

**Atermio** 基于 **[Apache License 2.0](./LICENSE)** 开源发布。

你可以完全免费地将 Atermio 用于个人学习、日常运维、修改分发或商业项目，但再分发时需遵守 Apache 2.0 条款（保留版权/许可证声明并标注修改，不含商标授权）。

---

## 🙏 致谢

感谢 [LINUX DO](https://linux.do/) 社区在网络分流与本地安全实践上的技术交流支持。

---

<div align="center">

**如果 Atermio 帮你省下了哪怕一次通宵排障的时间，欢迎点亮一颗 ⭐ Star 支持项目持续进化！**

</div>
